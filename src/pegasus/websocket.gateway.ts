import {OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, WebSocketGateway, WebSocketServer} from '@nestjs/websockets';
import {Logger} from "@nestjs/common";
import {Server, Socket} from "socket.io";
import {EventEmitter2, OnEvent} from "@nestjs/event-emitter";
import {WebSocketEvents} from "../shared/WebSocketEvents";
import {WebsocketToegangService} from "./websocket-toegang.service";

const MAX_TIMEOUT_MS = 2 ** 31 - 1;     // een langere setTimeout gaat meteen af

// Alleen voor een ingelogde starttoren: Pegasus stuurt zijn Helios access token mee (auth.token) en dat wordt gecontroleerd
// voordat de client verbonden is. Een Nest guard kan dat niet, die werkt alleen voor berichten van de client.
// Alleen het websocket transport (zo verbindt Pegasus ook), dan is er geen CORS nodig.
@WebSocketGateway({transports: ['websocket'], pingInterval: 5000, pingTimeout: 3000})
export class WebsocketGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
    private readonly logger = new Logger(WebsocketGateway.name);

    @WebSocketServer()
    private server: Server;

    constructor(private readonly eventEmitter: EventEmitter2,
                private readonly toegang: WebsocketToegangService) {
    }

    afterInit(server: Server) {
        server.use((client, next) => {
            this.toegang.controleer(client.handshake.auth?.token).then(
                (verlooptOp) => {
                    client.data.verlooptOp = verlooptOp;
                    next();
                },
                (e) => {
                    this.logger.warn(`Client geweigerd: ${client.id} ${e.message}`);
                    next(e);
                });
        });
    }

    handleConnection(client: Socket, ...args: any[]) {
        this.logger.log(`Client connected: ${client.id}`);

        // Is het token verlopen, dan de verbinding verbreken. Pegasus verbindt opnieuw met een nieuw token, zo worden de
        // rechten opnieuw gecontroleerd
        const timer = setTimeout(() => {
            this.logger.log(`Token verlopen: ${client.id}`);
            client.disconnect(true);
        }, Math.min(client.data.verlooptOp - Date.now(), MAX_TIMEOUT_MS));
        client.on('disconnect', () => clearTimeout(timer));

        client.emit('connection', 'Successfully connected to the server');
        this.eventEmitter.emit(WebSocketEvents.OnConnect);
    }
    handleDisconnect(client: Socket) {
        this.logger.log(`Client disconnected: ${client.id}`);
    }

    @OnEvent(WebSocketEvents.SendFlarmMessage)
    SendFlarmMessage(payload:any){
        this.server.emit('flarm', payload);
    }

    @OnEvent(WebSocketEvents.SendStartMessage)
    SendStartMessage(payload:any){
        this.logger.verbose('Sending start message');
        this.server.emit('start', payload);
    }
}
