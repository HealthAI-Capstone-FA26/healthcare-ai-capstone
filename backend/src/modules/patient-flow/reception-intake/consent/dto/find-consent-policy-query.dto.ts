import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

export class FindConsentPoliciesQueryDto {
  @ApiPropertyOptional({ description: 'ai_assisted_analysis | ai_model_training' })
  @IsOptional()
  @IsString()
  policyType?: string;
}