import { readFileSync } from 'fs';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { App, initializeApp, cert, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { getAuth } from 'firebase-admin/auth';
import { PrismaService } from '../prisma/prisma.service';
import { withTimeout } from '../resilience/with-timeout';
import { breakers } from '../resilience/breakers';
import { RedisService } from '../redis/redis.service';
import { FcmMessage, FcmRetryQueue, isRetryableFcmError, isStaleTokenError } from './fcm-retry-queue';

const FCM_SEND_TIMEOUT_MS = 10_000;

@Injectable()
export class FcmService implements OnModuleInit {
  private readonly logger = new Logger(FcmService.name);
  private app: App | null = null;
  private isConfigured = false;
  private readonly retryQueue: FcmRetryQueue;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    this.retryQueue = new FcmRetryQueue({
      redis: () => this.redis.getClient(),
      send: (token, payload) => this.sendRaw(token, payload),
      dropToken: (token) => this.dropToken(token),
      breakerOpen: () => breakers.fcm.isOpen,
    });
  }

  /** Every minute: retry queued pushes that are due (none while the FCM breaker is open). */
  @Cron('* * * * *')
  async retryFailedPushes(): Promise<void> {
    if (!this.isConfigured || !this.app) return;
    await this.retryQueue.processDue();
  }

  /** One FCM send through the shared breaker and a 10 s timeout. Throws the FCM error. */
  private sendRaw(token: string, payload: FcmMessage): Promise<string> {
    if (!this.app) return Promise.reject(new Error('Firebase not configured'));
    const messaging = getMessaging(this.app);
    return breakers.fcm.exec(() =>
      withTimeout(() => messaging.send({ ...(payload as object), token } as any), FCM_SEND_TIMEOUT_MS, 'FCM send'),
    );
  }

  /** Dead token: remove it from every device row and user row that holds it. */
  private async dropToken(token: string): Promise<void> {
    this.logger.debug(`Cleaning up stale FCM token: ${token.slice(0, 10)}...`);
    await this.prisma.userDevice.deleteMany({ where: { fcmToken: token } }).catch(() => {});
    await this.prisma.user.updateMany({ where: { fcmToken: token }, data: { fcmToken: null } }).catch(() => {});
  }

  /**
   * Send one message to each token. Dead token -> removed; breaker open / timeout / FCM server error ->
   * queued in `fcm:retry`; anything else -> logged. Never throws.
   */
  private async sendToTokens(tokens: Iterable<string>, payload: FcmMessage, label: string): Promise<void> {
    for (const token of tokens) {
      try {
        await this.sendRaw(token, payload);
      } catch (err) {
        if (isStaleTokenError(err)) {
          await this.dropToken(token);
        } else if (isRetryableFcmError(err)) {
          const queued = await this.retryQueue.enqueue(token, payload);
          this.logger.warn(
            `FCM send failed (${String((err as { message?: string })?.message ?? err)}): ${label} ${queued ? 'queued for retry' : 'dropped'}`,
          );
        } else {
          this.logger.warn(`FCM message dispatch error (${label}): ${String((err as { message?: string })?.message ?? err)}`);
        }
      }
    }
  }

  onModuleInit() {
    this.initFirebase();
  }

  /**
   * Service-account JSON from a key file: FIREBASE_CREDENTIALS (what the deploy .env sets) or
   * GOOGLE_APPLICATION_CREDENTIALS. Unreadable files are logged, not fatal.
   */
  private readCredentialsFile(): string | undefined {
    const path =
      this.config.get<string>('FIREBASE_CREDENTIALS') ??
      this.config.get<string>('GOOGLE_APPLICATION_CREDENTIALS');
    if (!path) return undefined;
    try {
      return readFileSync(path, 'utf8');
    } catch (e) {
      this.logger.error(`Firebase key file ${path} is not readable: ${String(e)}`);
      return undefined;
    }
  }

  private initFirebase() {
    try {
      const existingApps = getApps();
      if (existingApps.length > 0) {
        this.app = existingApps[0];
        this.isConfigured = true;
        this.logger.log('Reusing existing Firebase Admin app initialization');
        return;
      }

      const serviceAccountJson =
        this.config.get<string>('FIREBASE_SERVICE_ACCOUNT_JSON') ??
        this.readCredentialsFile();
      const projectId = this.config.get<string>('FIREBASE_PROJECT_ID');
      const clientEmail = this.config.get<string>('FIREBASE_CLIENT_EMAIL');
      const privateKey = this.config.get<string>('FIREBASE_PRIVATE_KEY');

      if (serviceAccountJson) {
        let creds: any;
        try {
          creds = JSON.parse(serviceAccountJson);
        } catch {
          creds = serviceAccountJson;
        }
        this.app = initializeApp({
          credential: cert(creds),
        });
        this.isConfigured = true;
        this.logger.log('Firebase Admin initialized with service account JSON');
      } else if (clientEmail && privateKey) {
        const formattedKey = privateKey.replace(/\\n/g, '\n');
        this.app = initializeApp({
          credential: cert({
            projectId: projectId || 'chataura',
            clientEmail,
            privateKey: formattedKey,
          }),
        });
        this.isConfigured = true;
        this.logger.log('Firebase Admin initialized with client email and key');
      } else if (projectId) {
        this.app = initializeApp({
          projectId,
        });
        this.isConfigured = true;
        this.logger.log(`Firebase Admin initialized with project ID: ${projectId}`);
      } else {
        this.logger.warn(
          'Firebase Admin credentials not provided in environment. Background FCM push notifications will run in mock/log mode.',
        );
      }
    } catch (e) {
      this.logger.warn(
        `Failed to initialize Firebase Admin: ${String(e)}. Running in mock/fallback mode.`,
      );
    }
  }

  /** Initialised Firebase Admin app, or null when credentials are missing. */
  getApp(): App | null {
    return this.isConfigured ? this.app : null;
  }

  /**
   * Firebase custom token whose uid is the ChatAura account id. Firestore rules compare message
   * sender ids with `request.auth.uid`, so nobody can post or read as another user.
   * Null when Firebase Admin has no signing credentials.
   */
  async createCustomToken(userId: bigint): Promise<string | null> {
    if (!this.app || !this.isConfigured) return null;
    try {
      return await getAuth(this.app).createCustomToken(String(userId));
    } catch (e) {
      this.logger.warn(`createCustomToken failed: ${String(e)}`);
      return null;
    }
  }

  /** `conversations/{id}.members` — the Firestore rules' access list for that chat. */
  async setConversationMembers(conversationId: bigint, memberIds: bigint[]): Promise<boolean> {
    if (!this.app || !this.isConfigured) return false;
    try {
      const { getFirestore } = await import('firebase-admin/firestore');
      await getFirestore(this.app)
        .collection('conversations')
        .doc(String(conversationId))
        .set({ members: memberIds.map((id) => String(id)), updatedAt: new Date() }, { merge: true });
      return true;
    } catch (e) {
      this.logger.warn(`setConversationMembers(${conversationId}) failed: ${String(e)}`);
      return false;
    }
  }

  /** Simple push to every device of one user (e.g. a reward payout). Never throws. */
  async sendUserNotification(params: {
    userId: bigint;
    title: string;
    body: string;
    data?: Record<string, string>;
  }): Promise<void> {
    try {
      const [user, devices] = await Promise.all([
        this.prisma.user.findUnique({ where: { id: params.userId }, select: { fcmToken: true } }),
        this.prisma.userDevice.findMany({ where: { userId: params.userId }, select: { fcmToken: true } }),
      ]);
      const tokens = new Set<string>();
      for (const t of [user?.fcmToken, ...devices.map((d) => d.fcmToken)]) {
        if (t && t.trim().length > 10) tokens.add(t.trim());
      }
      if (tokens.size === 0) return;
      if (!this.isConfigured || !this.app) {
        this.logger.debug(`[MOCK FCM] ${params.userId}: ${params.title} — ${params.body}`);
        return;
      }
      await this.sendToTokens(
        tokens,
        {
          data: params.data ?? {},
          notification: { title: params.title, body: params.body },
          android: { priority: 'high', notification: { sound: 'default' } },
        },
        `push to user ${params.userId} (${params.title})`,
      );
    } catch (e) {
      this.logger.warn(`sendUserNotification(${params.userId}) failed: ${String(e)}`);
    }
  }

  /**
   * Send background push notification for DIRECT CHAT MESSAGES ONLY.
   * Call-related push notifications are discarded and will never be dispatched.
   */
  async sendDirectChatMessageNotification(params: {
    recipientUserId: bigint;
    conversationId: number | string;
    senderId: number | string;
    senderName: string;
    messageText: string;
    messageType: string;
  }): Promise<void> {
    try {
      // Find recipient active tokens
      const [user, devices] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: params.recipientUserId },
          select: { fcmToken: true },
        }),
        this.prisma.userDevice.findMany({
          where: { userId: params.recipientUserId },
          select: { id: true, fcmToken: true },
        }),
      ]);

      const tokens = new Set<string>();
      if (user?.fcmToken && user.fcmToken.trim().length > 10) {
        tokens.add(user.fcmToken.trim());
      }
      for (const d of devices) {
        if (d.fcmToken && d.fcmToken.trim().length > 10) {
          tokens.add(d.fcmToken.trim());
        }
      }

      if (tokens.size === 0) {
        return;
      }

      const bodyText =
        params.messageType === 'image'
          ? 'Sent a photo'
          : params.messageType === 'gift'
            ? 'Sent a virtual gift'
            : params.messageText || 'Sent a message';

      const dataPayload: Record<string, string> = {
        type: 'new_message',
        conversation_id: String(params.conversationId),
        sender_id: String(params.senderId),
        sender_name: params.senderName || 'User',
        message: bodyText,
        msg_type: params.messageType || 'text',
      };

      if (!this.isConfigured || !this.app) {
        this.logger.debug(
          `[MOCK FCM] Dispatched chat notification to user ${params.recipientUserId} (${tokens.size} tokens): ${bodyText}`,
        );
        return;
      }

      await this.sendToTokens(
        tokens,
        {
          data: dataPayload,
          notification: {
            title: params.senderName || 'ChatAura',
            body: bodyText,
          },
          android: {
            priority: 'high',
            notification: {
              clickAction: 'FLUTTER_NOTIFICATION_CLICK',
              sound: 'default',
            },
          },
        },
        `chat push to user ${params.recipientUserId}`,
      );
    } catch (outerErr) {
      // Must NEVER throw or disrupt the chat message sending flow
      this.logger.warn(`FCM service outer failure: ${String(outerErr)}`);
    }
  }
}
