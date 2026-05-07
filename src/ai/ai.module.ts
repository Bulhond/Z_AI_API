import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { SapSoapService } from '../sap/sap-soap.service';
import { SapAdtService } from '../sap/sap-adt.service';

@Module({
  controllers: [AiController],
  providers: [AiService, SapSoapService, SapAdtService],
})
export class AiModule {}