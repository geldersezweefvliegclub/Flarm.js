import { Module } from '@nestjs/common';
import { PegasusService } from './pegasus.service';
import { WebsocketGateway } from './websocket.gateway';
import { WebsocketToegangService } from './websocket-toegang.service';
import { HeliosModule } from '../helios/helios.module';

@Module({
  imports: [HeliosModule],
  providers: [PegasusService, WebsocketGateway, WebsocketToegangService]
})
export class PegasusModule {}
