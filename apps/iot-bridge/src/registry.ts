// AWS IoT Core device registry for SLA-managed devices. Provisioning follows
// IoT-Platform-BE's AwsService (thing + X.509 certificate + policy + principal
// attachment); decommissioning reverses it. Things carry only the agreement and
// the sensor kind: patient identifiers never reach AWS.
import {
  CertificateStatus,
  IoTClient,
  AddThingToThingGroupCommand,
  AttachPolicyCommand,
  AttachThingPrincipalCommand,
  CreateKeysAndCertificateCommand,
  CreateThingCommand,
  DeleteCertificateCommand,
  DeleteThingCommand,
  DescribeEndpointCommand,
  DetachPolicyCommand,
  DetachThingPrincipalCommand,
  ListThingPrincipalsCommand,
  UpdateCertificateCommand,
} from '@aws-sdk/client-iot';
import { IoTDataPlaneClient, UpdateThingShadowCommand } from '@aws-sdk/client-iot-data-plane';
import type { SensorKind } from '@zk-sla/shared-entities';

/** The subset of the SDK clients the registry uses; tests pass fakes. */
export interface IotApi {
  send(command: object): Promise<any>;
}

export interface RegistryOptions {
  thingPolicy: string;
  thingType?: string;
  thingGroup?: string;
  rootCaPem?: string;
}

export interface ProvisionRequest {
  thingName: string;
  agreementId: string;
  kind: SensorKind;
}

export interface ProvisionedThing {
  thingName: string;
  thingArn: string;
  certificateId: string;
  certificateArn: string;
  certificatePem: string;
  privateKey: string;
  rootCaPem?: string;
}

/** Desired state written to the Device Shadow: the SLA terms the device must honour. */
export interface SlaShadow {
  agreementId: string;
  samplingHz?: number;
  maxLatencyMs: number;
  maxIntervalSec: number;
}

export const THING_NAME = /^[a-zA-Z0-9:_-]{1,128}$/;

export class IotRegistry {
  constructor(
    private readonly iot: IotApi,
    private readonly data: IotApi,
    private readonly opts: RegistryOptions,
  ) {}

  static create(region: string, opts: RegistryOptions, dataEndpoint: string) {
    return new IotRegistry(
      new IoTClient({ region }),
      new IoTDataPlaneClient({ region, endpoint: `https://${dataEndpoint}` }),
      opts,
    );
  }

  /** `iot:Data-ATS` endpoint devices and the bridge connect to. */
  static async dataEndpoint(region: string): Promise<string> {
    const out = await new IoTClient({ region }).send(
      new DescribeEndpointCommand({ endpointType: 'iot:Data-ATS' }),
    );
    return out.endpointAddress!;
  }

  async provision(req: ProvisionRequest): Promise<ProvisionedThing> {
    if (!THING_NAME.test(req.thingName)) throw new Error('invalid thing name');
    const thing = await this.iot.send(
      new CreateThingCommand({
        thingName: req.thingName,
        thingTypeName: this.opts.thingType,
        attributePayload: { attributes: { agreementId: req.agreementId, kind: req.kind }, merge: false },
      }),
    );
    if (this.opts.thingGroup) {
      await this.iot.send(
        new AddThingToThingGroupCommand({ thingName: req.thingName, thingGroupName: this.opts.thingGroup }),
      );
    }
    const cert = await this.iot.send(new CreateKeysAndCertificateCommand({ setAsActive: true }));
    await this.iot.send(
      new AttachPolicyCommand({ policyName: this.opts.thingPolicy, target: cert.certificateArn }),
    );
    await this.iot.send(
      new AttachThingPrincipalCommand({ thingName: req.thingName, principal: cert.certificateArn }),
    );
    return {
      thingName: thing.thingName,
      thingArn: thing.thingArn,
      certificateId: cert.certificateId,
      certificateArn: cert.certificateArn,
      certificatePem: cert.certificatePem,
      privateKey: cert.keyPair.PrivateKey,
      rootCaPem: this.opts.rootCaPem,
    };
  }

  /** Deactivates and deletes every certificate of the thing, then the thing itself. */
  async decommission(thingName: string): Promise<{ certificates: number }> {
    const { principals = [] } = await this.iot.send(new ListThingPrincipalsCommand({ thingName }));
    for (const principal of principals as string[]) {
      const certificateId = principal.split('/').pop()!;
      await this.iot.send(new DetachThingPrincipalCommand({ thingName, principal }));
      await this.iot.send(new DetachPolicyCommand({ policyName: this.opts.thingPolicy, target: principal }));
      await this.iot.send(
        new UpdateCertificateCommand({ certificateId, newStatus: CertificateStatus.INACTIVE }),
      );
      await this.iot.send(new DeleteCertificateCommand({ certificateId }));
    }
    await this.iot.send(new DeleteThingCommand({ thingName }));
    return { certificates: principals.length };
  }

  async configureSla(thingName: string, sla: SlaShadow) {
    const payload = new TextEncoder().encode(JSON.stringify({ state: { desired: { sla } } }));
    await this.data.send(new UpdateThingShadowCommand({ thingName, shadowName: 'sla', payload }));
  }
}
