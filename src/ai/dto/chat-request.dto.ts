import { IsString, IsIn, IsOptional, IsArray, ValidateNested, IsInt, IsBoolean, IsNumber } from 'class-validator';
import { Type } from 'class-transformer';

class AttachmentDto {
  @IsString()
  mimeType: string;

  @IsString()
  data: string;
}

export class ChatRequestDto {
  @IsString()
  @IsIn(['gemini', 'deepseek'])
  provider: 'gemini' | 'deepseek';

  @IsString()
  model: string;

  @IsOptional()
  @IsInt()
  sessionId?: number | null;

  @IsString()
  @IsOptional()
  prompt?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tools?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttachmentDto)
  attachments?: AttachmentDto[];

  @IsOptional()
  @IsBoolean()
  clarifierEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  abapEnabled?: boolean;

  @IsOptional()
  @IsString()
  sapVersion?: string;

  @IsOptional()
  @IsBoolean()
  sapLogonEnabled?: boolean;

  @IsOptional()
  @IsString()
  sapHost?: string;

  @IsOptional()
  @IsString()
  sapClient?: string;

  @IsOptional()
  @IsString()
  sapUsername?: string;

  @IsOptional()
  @IsString()
  sapPassword?: string;

  @IsOptional()
  @IsNumber()
  deepseekTemperature?: number;
}
