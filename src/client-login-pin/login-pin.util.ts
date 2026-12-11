import { BadRequestException } from '@nestjs/common';

/** Client login PINs are exactly this many digits. */
export const LOGIN_PIN_LENGTH = 6;
export const LOGIN_PIN_PATTERN = /^\d{6}$/;
/** Wrong PINs in a row before sign-in is locked, and for how long. */
export const LOGIN_PIN_MAX_ATTEMPTS = 5;
export const LOGIN_PIN_LOCK_MINUTES = 30;

/** A PIN anyone would try first: one digit repeated, or a straight run such as 123456 or 654321. */
export function isGuessablePin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const steps = new Set<number>();
  for (let i = 1; i < pin.length; i++) steps.add((Number(pin[i]) - Number(pin[i - 1]) + 10) % 10);
  return steps.size === 1 && (steps.has(1) || steps.has(9));
}

/** Throws 400 unless `pin` is six digits and not an obvious one. */
export function assertAcceptablePin(pin: string): void {
  if (!LOGIN_PIN_PATTERN.test(pin)) {
    throw new BadRequestException(`The PIN must be exactly ${LOGIN_PIN_LENGTH} digits`);
  }
  if (isGuessablePin(pin)) {
    throw new BadRequestException('Choose a PIN that is harder to guess: not one digit repeated or a straight run such as 123456');
  }
}
