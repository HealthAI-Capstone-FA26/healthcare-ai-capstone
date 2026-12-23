import { PartialType } from '@nestjs/swagger';
import { CreateDiagnosisConclusionDto } from './create-diagnosis-conclusion.dto';

export class UpdateDiagnosisConclusionDto extends PartialType(CreateDiagnosisConclusionDto) {}
