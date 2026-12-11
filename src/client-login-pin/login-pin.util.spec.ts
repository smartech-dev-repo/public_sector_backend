import { BadRequestException } from '@nestjs/common';
import { assertAcceptablePin, isGuessablePin } from './login-pin.util';

describe('login PIN rules', () => {
  it.each(['000000', '777777', '123456', '654321', '890123', '345678'])('refuses the obvious PIN %s', (pin) => {
    expect(isGuessablePin(pin)).toBe(true);
    expect(() => assertAcceptablePin(pin)).toThrow(BadRequestException);
  });

  it.each(['12345', '1234567', 'abcdef', '12 456', ''])('refuses %p, which is not six digits', (pin) => {
    expect(() => assertAcceptablePin(pin)).toThrow('exactly 6 digits');
  });

  it.each(['284917', '102938', '112233', '135790'])('accepts %s', (pin) => {
    expect(() => assertAcceptablePin(pin)).not.toThrow();
  });
});
