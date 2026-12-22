import { registerDecorator, ValidationOptions, ValidationArguments } from 'class-validator';

/**
 * Kiểm tra chuỗi ngày (ISO date string) không nằm ở tương lai (sau thời điểm hiện tại).
 */
export function IsNotFutureDate(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isNotFutureDate',
      target: object.constructor,
      propertyName,
      options: {
        message: 'Ngày không được nằm ở tương lai',
        ...validationOptions,
      },
      validator: {
        validate(value: unknown, _args: ValidationArguments) {
          if (value === undefined || value === null || value === '') {
            return true;
          }
          if (typeof value !== 'string') {
            return false;
          }
          const parsed = new Date(value);
          if (Number.isNaN(parsed.getTime())) {
            return false;
          }
          const endOfTodayUtc = new Date();
          endOfTodayUtc.setUTCHours(23, 59, 59, 999);
          return parsed.getTime() <= endOfTodayUtc.getTime();
        },
      },
    });
  };
}
