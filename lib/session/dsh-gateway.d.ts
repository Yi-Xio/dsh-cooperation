import type { Context } from '@deepseek-ai/cordis';
import type { DeliveryOutcome, DeliveryRequest, SessionGateway } from './gateway.js';
/**
 * DSH Host adapter that inspects ordinary Sessions without activating them and
 * installs accepted remote text through the native Session controller inbox path.
 */
export declare class DshSessionGateway implements SessionGateway {
    private readonly ctx;
    /** @param ctx - Host context carrying Agent, Session controller, query, and workspace services. */
    constructor(ctx: Context);
    /** Deliver one authenticated collaboration envelope to its configured target. */
    deliver(request: DeliveryRequest): Promise<DeliveryOutcome>;
    private isArchived;
    private deliverToAgent;
}
