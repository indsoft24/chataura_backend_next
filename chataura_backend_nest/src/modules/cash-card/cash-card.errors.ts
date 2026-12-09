import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

/** Throws the app's usual `{ success: false, error: { code, message } }` body. */
export function cashCardError(
  code: string,
  message: string,
  status: 'bad' | 'forbidden' | 'missing' = 'bad',
): never {
  const body = { success: false, error: { code, message } };
  if (status === 'forbidden') throw new ForbiddenException(body);
  if (status === 'missing') throw new NotFoundException(body);
  throw new BadRequestException(body);
}
