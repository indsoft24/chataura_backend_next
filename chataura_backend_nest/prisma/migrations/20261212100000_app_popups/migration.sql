-- In-app popups (recharge offers / pictures shown on app open). Feature switch app_popups_enabled ships off.
CREATE TABLE "app_popups" (
    "id" BIGSERIAL NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "image_url" VARCHAR(500),
    "package_ids" BIGINT[] DEFAULT ARRAY[]::BIGINT[],
    "action_target" VARCHAR(64),
    "audience" VARCHAR(20) NOT NULL DEFAULT 'all',
    "starts_at" TIMESTAMPTZ(6),
    "ends_at" TIMESTAMPTZ(6),
    "priority" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "app_popups_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "app_popups_is_active_idx" ON "app_popups"("is_active");

CREATE TABLE "app_popup_views" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "popup_id" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "app_popup_views_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "app_popup_views_user_id_created_at_idx" ON "app_popup_views"("user_id", "created_at");
CREATE INDEX "app_popup_views_popup_id_idx" ON "app_popup_views"("popup_id");

CREATE TABLE "offer_packages" (
    "package_id" BIGINT NOT NULL,
    "per_user_limit" INTEGER NOT NULL DEFAULT 1,
    "items" JSONB NOT NULL DEFAULT '[]',
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "offer_packages_pkey" PRIMARY KEY ("package_id")
);

CREATE TABLE "offer_grants" (
    "purchase_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "package_id" BIGINT NOT NULL,
    "given" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "offer_grants_pkey" PRIMARY KEY ("purchase_id")
);
CREATE INDEX "offer_grants_user_id_idx" ON "offer_grants"("user_id");
