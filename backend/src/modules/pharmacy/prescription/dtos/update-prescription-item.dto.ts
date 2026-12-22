import { PartialType } from '@nestjs/swagger';
import { PrescriptionItemDto } from './prescription-item.dto';

export class UpdatePrescriptionItemDto extends PartialType(PrescriptionItemDto) {}
