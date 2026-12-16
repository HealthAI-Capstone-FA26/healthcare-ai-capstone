export const PREPAID_APPOINTMENT_CONFIRMED_EVENT = 'appointment.prepaid-confirmed';

export class PrepaidAppointmentConfirmedEvent {
  constructor(
    public readonly appointmentId: string,
    public readonly invoiceId: string,
  ) {}
}
