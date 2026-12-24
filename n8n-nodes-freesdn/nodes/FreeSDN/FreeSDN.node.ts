// SPDX-License-Identifier: MIT
// Copyright (C) 2024-2026 FreeSDN
import type {
  IDataObject,
  IExecuteFunctions,
  ILoadOptionsFunctions,
  INodeExecutionData,
  INodePropertyOptions,
  INodeType,
  INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { apiRequest, apiRequestAllItems } from './GenericFunctions';

const listResources: Record<string, {
  path: string;
  pagination: 'page' | 'skip' | 'offset';
  itemKey: string;
}> = {
  device: { path: '/devices/', pagination: 'page', itemKey: 'items' },
  site: { path: '/sites/', pagination: 'page', itemKey: 'items' },
  controller: { path: '/controllers/', pagination: 'page', itemKey: 'items' },
  automation: { path: '/automation/', pagination: 'page', itemKey: 'items' },
  backup: { path: '/backups/', pagination: 'page', itemKey: 'items' },
  vlan: { path: '/network/vlans', pagination: 'skip', itemKey: 'items' },
  wifi: { path: '/network/wifi', pagination: 'skip', itemKey: 'items' },
  alert: { path: '/alert-rules/alerts', pagination: 'offset', itemKey: 'alerts' },
};

interface FabricCatalogOp {
  id: string;
  title?: string;
  write?: boolean;
  permission?: string | null;
}

export class FreeSDN implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'FreeSDN',
    name: 'freeSDN',
    icon: 'file:freesdn.svg',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: 'Interact with FreeSDN network management platform',
    defaults: {
      name: 'FreeSDN',
    },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [
      {
        name: 'freeSDNApi',
        required: true,
      },
    ],
    properties: [
      // ── Resource selector ──────────────────────────────────────────────
      {
        displayName: 'Resource',
        name: 'resource',
        type: 'options',
        noDataExpression: true,
        options: [
          { name: 'Fabric (Catalog Op / Event)', value: 'fabric' },
          { name: 'Alert', value: 'alert' },
          { name: 'Automation Rule', value: 'automation' },
          { name: 'Backup', value: 'backup' },
          { name: 'Controller', value: 'controller' },
          { name: 'Device', value: 'device' },
          { name: 'Site', value: 'site' },
          { name: 'VLAN', value: 'vlan' },
          { name: 'WiFi Network', value: 'wifi' },
        ],
        default: 'fabric',
      },

      // ── Fabric: catalog-driven operations (self-updating) ──────────────
      {
        displayName: 'Fabric Action',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['fabric'] } },
        options: [
          {
            name: 'Invoke Operation',
            value: 'invoke',
            description: 'Run any FreeSDN Fabric operation (writes stage for sign-off)',
            action: 'Invoke a Fabric operation',
          },
          {
            name: 'Emit Event',
            value: 'emit',
            description: 'Post an external callback into FreeSDN (fires matching Connections)',
            action: 'Emit a Fabric event',
          },
        ],
        default: 'invoke',
      },
      {
        // The operation list is loaded LIVE from GET /fabric/catalog, so it
        // reflects whatever this FreeSDN instance can do — no node update needed.
        displayName: 'Operation Name or ID',
        name: 'fabricOperationId',
        type: 'options',
        typeOptions: { loadOptionsMethod: 'getFabricOperations' },
        required: true,
        default: '',
        description:
          'The Fabric operation to invoke. Choose from the list (loaded live from the connected FreeSDN), or specify an ID using an expression.',
        displayOptions: { show: { resource: ['fabric'], operation: ['invoke'] } },
      },
      {
        displayName: 'Parameters (JSON)',
        name: 'fabricParams',
        type: 'json',
        default: '{}',
        description: 'Parameters for the operation (matches its input schema)',
        displayOptions: { show: { resource: ['fabric'], operation: ['invoke'] } },
      },
      {
        displayName: 'Name',
        name: 'ingestName',
        type: 'string',
        default: 'n8n_callback',
        description: 'Routing label (sanitized to [a-z0-9_-]); match it in a Connection condition on payload.name',
        displayOptions: { show: { resource: ['fabric'], operation: ['emit'] } },
      },
      {
        displayName: 'Payload (JSON)',
        name: 'ingestPayload',
        type: 'json',
        default: '{}',
        description: 'The JSON body to carry into FreeSDN as the ingest.external event data',
        displayOptions: { show: { resource: ['fabric'], operation: ['emit'] } },
      },

      // ── Device operations ──────────────────────────────────────────────
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['device'] } },
        options: [
          { name: 'Get', value: 'get', description: 'Get a single device', action: 'Get a device' },
          { name: 'Get Many', value: 'getAll', description: 'Get multiple devices', action: 'Get many devices' },
          { name: 'Get Clients', value: 'getClients', description: 'Get clients connected to a device', action: 'Get clients' },
          { name: 'Get Ports', value: 'getPorts', description: 'Get ports on a switch', action: 'Get ports' },
          { name: 'Reboot', value: 'reboot', description: 'Reboot a device', action: 'Reboot a device' },
        ],
        default: 'getAll',
      },

      // ── Alert operations ──────────────────────────────────────────────
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['alert'] } },
        options: [
          { name: 'Get', value: 'get', action: 'Get an alert' },
          { name: 'Get Many', value: 'getAll', action: 'Get many alerts' },
          { name: 'Acknowledge', value: 'acknowledge', action: 'Acknowledge an alert' },
          { name: 'Resolve', value: 'resolve', action: 'Resolve an alert' },
        ],
        default: 'getAll',
      },

      // ── VLAN operations ────────────────────────────────────────────────
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['vlan'] } },
        options: [
          { name: 'Create', value: 'create', action: 'Create a VLAN' },
          { name: 'Delete', value: 'delete', action: 'Delete a VLAN' },
          { name: 'Get', value: 'get', action: 'Get a VLAN' },
          { name: 'Get Many', value: 'getAll', action: 'Get many VLANs' },
          { name: 'Update', value: 'update', action: 'Update a VLAN' },
        ],
        default: 'getAll',
      },

      // ── Site / Controller / WiFi / Automation / Backup — Get + Get Many
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['site', 'controller', 'wifi'] } },
        options: [
          { name: 'Get', value: 'get', action: 'Get one' },
          { name: 'Get Many', value: 'getAll', action: 'Get many' },
        ],
        default: 'getAll',
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['automation'] } },
        options: [
          { name: 'Get Many', value: 'getAll', action: 'Get many rules' },
          { name: 'Enable', value: 'enable', action: 'Enable a rule' },
          { name: 'Disable', value: 'disable', action: 'Disable a rule' },
        ],
        default: 'getAll',
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['backup'] } },
        options: [
          { name: 'Create', value: 'create', action: 'Create a backup' },
          { name: 'Get', value: 'get', action: 'Get a backup' },
          { name: 'List', value: 'getAll', action: 'List backups' },
        ],
        default: 'getAll',
      },

      // ── Shared ID field ────────────────────────────────────────────────
      {
        displayName: 'ID',
        name: 'id',
        type: 'string',
        required: true,
        default: '',
        displayOptions: {
          show: {
            operation: ['get', 'reboot', 'acknowledge', 'resolve', 'delete', 'update', 'enable', 'disable', 'getClients', 'getPorts'],
          },
        },
        description: 'The ID of the resource',
      },

      // ── Filters for getAll ─────────────────────────────────────────────
      {
        displayName: 'Return All',
        name: 'returnAll',
        type: 'boolean',
        default: false,
        displayOptions: { show: { operation: ['getAll'] } },
        description: 'Whether to return all results or only up to a given limit',
      },
      {
        displayName: 'Limit',
        name: 'limit',
        type: 'number',
        default: 50,
        typeOptions: { minValue: 1 },
        displayOptions: {
          show: { operation: ['getAll'], returnAll: [false] },
        },
        description: 'Max number of results to return',
      },

      // ── VLAN create/update fields ──────────────────────────────────────
      {
        displayName: 'VLAN ID',
        name: 'vlanId',
        type: 'number',
        required: true,
        default: 100,
        displayOptions: { show: { resource: ['vlan'], operation: ['create'] } },
      },
      {
        displayName: 'VLAN Name',
        name: 'vlanName',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { resource: ['vlan'], operation: ['create', 'update'] } },
      },
      {
        displayName: 'Site ID',
        name: 'vlanSiteId',
        type: 'string',
        required: true,
        default: '',
        description: 'The ID of the site the VLAN belongs to',
        displayOptions: { show: { resource: ['vlan'], operation: ['create'] } },
      },

      {
        displayName: 'Backup Name',
        name: 'backupName',
        type: 'string',
        required: true,
        default: 'n8n configuration snapshot',
        description: 'Name of the encrypted configuration snapshot (excludes secrets)',
        displayOptions: { show: { resource: ['backup'], operation: ['create'] } },
      },

      // ── Reboot confirmation ───────────────────────────────────────────
      {
        displayName: 'Confirm Reboot',
        name: 'confirmReboot',
        type: 'boolean',
        required: true,
        default: false,
        description: 'Whether to really reboot the device. It is offline until it is back up, and so is everything connected through it.',
        displayOptions: { show: { resource: ['device'], operation: ['reboot'] } },
      },
    ],
  };

  methods = {
    loadOptions: {
      // Populate the Fabric "Operation" dropdown live from GET /fabric/catalog,
      // so the node self-updates as the connected FreeSDN gains capabilities.
      async getFabricOperations(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
        const catalog = (await apiRequest.call(this, 'GET', '/fabric/catalog')) as {
          operations?: FabricCatalogOp[];
        };
        const ops = catalog.operations ?? [];
        ops.sort((a, b) => a.id.localeCompare(b.id));
        return ops.map((o) => ({
          name: `${o.title || o.id}${o.write ? ' (writes - stages)' : ''}`,
          value: o.id,
          description: o.permission ? `permission: ${o.permission}` : 'no permission required',
        }));
      },
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const returnData: INodeExecutionData[] = [];

    const resource = this.getNodeParameter('resource', 0) as string;
    const operation = this.getNodeParameter('operation', 0) as string;

    for (let i = 0; i < items.length; i++) {
      let responseData: unknown;

      try {
        if (operation === 'getAll' && listResources[resource]) {
          const { path, pagination, itemKey } = listResources[resource];
          const maximum = this.getNodeParameter('returnAll', i)
            ? Infinity : this.getNodeParameter('limit', i) as number;
          if (maximum !== Infinity && (!Number.isInteger(maximum) || maximum < 1)) {
            throw new NodeOperationError(this.getNode(), 'Limit must be a positive integer', { itemIndex: i });
          }
          responseData = await apiRequestAllItems.call(
            this, 'GET', path, {}, {}, pagination, itemKey, maximum,
          );
        } else if (resource === 'fabric') {
          if (operation === 'invoke') {
            const opId = this.getNodeParameter('fabricOperationId', i) as string;
            const raw = this.getNodeParameter('fabricParams', i, {}) as unknown;
            const params = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw ?? {});
            responseData = await apiRequest.call(
              this,
              'POST',
              `/fabric/operations/${encodeURIComponent(opId)}/invoke`,
              { params },
            );
          } else if (operation === 'emit') {
            const name = this.getNodeParameter('ingestName', i) as string;
            const raw = this.getNodeParameter('ingestPayload', i, {}) as unknown;
            const payload = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw ?? {});
            responseData = await apiRequest.call(this, 'POST', '/fabric/ingest', { name, payload });
          }
        } else if (resource === 'device') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/devices/${id}`);

          } else if (operation === 'getClients') {
            // /devices/{id}/clients does not exist and never did; this returned
            // 404 for every user who selected the operation. Clients are a
            // network-module resource filtered by SITE, so resolve the device's
            // site first and list against that.
            const id = this.getNodeParameter('id', i) as string;
            const device = (await apiRequest.call(this, 'GET', `/devices/${id}`)) as IDataObject;
            const siteId = device.site_id as string | undefined;
            if (!siteId) {
              throw new NodeOperationError(
                this.getNode(),
                `Device ${id} is not assigned to a site, so its clients cannot be listed.`,
                { itemIndex: i },
              );
            }
            // One n8n item with the list in it, as before, but with all of them: 1000 is
            // the most that this route gives at a time.
            const rows = await apiRequestAllItems.call(
              this, 'GET', '/network/clients', {}, { site_id: siteId }, 'skip', 'items',
              Infinity, 1000,
            ) as IDataObject[];
            // The list is sorted by when a client was last seen: one that is seen between two
            // pages moves to the front, and another one comes a second time.
            const clients = [...new Map(rows.map((client) => [client.id, client])).values()];
            responseData = {
              items: clients, total: clients.length, skip: 0, limit: clients.length,
            };
          } else if (operation === 'getPorts') {
            // Ports are served by the network module, not the core device
            // router: /devices/{id}/ports 404s.
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/network/devices/${id}/ports`);
          } else if (operation === 'reboot') {
            const id = this.getNodeParameter('id', i) as string;
            // The API refuses a reboot without confirm=true (400), and the operator gives
            // it here: the node never confirms on its own.
            const confirm = this.getNodeParameter('confirmReboot', i, false) as boolean;
            if (confirm !== true) {
              throw new NodeOperationError(
                this.getNode(),
                `Device ${id} was not rebooted: turn on "Confirm Reboot" to reboot it.`,
                { itemIndex: i },
              );
            }
            responseData = await apiRequest.call(
              this,
              'POST',
              `/devices/${id}/reboot`,
              {},
              { confirm },
            );
          }
        } else if (resource === 'alert') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/alert-rules/alerts/${id}`);
          } else if (operation === 'acknowledge') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'POST', `/alert-rules/alerts/${id}/acknowledge`);
          } else if (operation === 'resolve') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'POST', `/alert-rules/alerts/${id}/resolve`);
          }
        } else if (resource === 'vlan') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/network/vlans/${id}`);
          } else if (operation === 'create') {
            const vlanId = this.getNodeParameter('vlanId', i) as number;
            const vlanName = this.getNodeParameter('vlanName', i) as string;
            // Without a site the API refuses it (422): every VLAN is found by its site.
            const siteId = this.getNodeParameter('vlanSiteId', i) as string;
            responseData = await apiRequest.call(
              this,
              'POST',
              '/network/vlans',
              { vlan_id: vlanId, name: vlanName, site_id: siteId },
            );
          } else if (operation === 'update') {
            const id = this.getNodeParameter('id', i) as string;
            const vlanName = this.getNodeParameter('vlanName', i) as string;
            responseData = await apiRequest.call(this, 'PATCH', `/network/vlans/${id}`, { name: vlanName });
          } else if (operation === 'delete') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'DELETE', `/network/vlans/${id}`);
          }
        } else if (resource === 'site') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/sites/${id}`);
          }
        } else if (resource === 'controller') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/controllers/${id}`);
          }
        } else if (resource === 'wifi') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/network/wifi/${id}`);
          }
        } else if (resource === 'automation') {
          if (operation === 'enable') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'POST', `/automation/${id}/enable`);
          } else if (operation === 'disable') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'POST', `/automation/${id}/disable`);
          }
        } else if (resource === 'backup') {
          if (operation === 'get') {
            const id = this.getNodeParameter('id', i) as string;
            responseData = await apiRequest.call(this, 'GET', `/backups/${id}`);
          } else if (operation === 'create') {
            const name = this.getNodeParameter('backupName', i) as string;
            responseData = await apiRequest.call(this, 'POST', '/backups/', { name });
          }
        }

        const rows = Array.isArray(responseData) ? responseData : [responseData];
        for (const row of rows) {
          returnData.push({ json: (row ?? {}) as IDataObject, pairedItem: i });
        }
      } catch (error) {
        if (this.continueOnFail()) {
          returnData.push({ json: { error: (error as Error).message }, pairedItem: i });
        } else {
          throw error;
        }
      }
    }

    return [returnData];
  }
}
