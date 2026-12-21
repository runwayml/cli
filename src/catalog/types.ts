import type { ModelCatalogListResponse } from '@runwayml/sdk/resources/model-catalog';

export type CatalogMedium = ModelCatalogListResponse.Model['medium'];

export type CatalogTaskState = ModelCatalogListResponse.Model.Entry['state'];

export type ModelBillingUnit =
  | 'credits_per_second'
  | 'credits_per_image'
  | 'credits_per_mesh'
  | 'credits_per_frame'
  | 'credits_per_input_character'
  | 'credits_per_output_second'
  | 'credits_per_input_second'
  | (string & {});

export interface PublicCatalogModelPriceRate {
  credits: number;
  [condition: string]: unknown;
}

export interface PublicCatalogModelPrice {
  unit: ModelBillingUnit;
  credits: number;
  maximumCredits?: number;
  minimumCredits?: number;
  defaultCredits?: number;
  unitsPerCharge?: number;
  quantityRounding?: 'floor' | 'ceil';
  rates?: PublicCatalogModelPriceRate[];
}

export interface JsonSchema {
  $schema?: string;
  title?: string;
  description?: string;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  deprecated?: boolean;
  discriminator?: { propertyName: string };
  example?: unknown;
  [key: string]: unknown;
}

export interface PublicCatalogEntry extends ModelCatalogListResponse.Model.Entry {
  price?: PublicCatalogModelPrice | null;
  inputSchema?: JsonSchema;
}

export interface PublicCatalogModel extends Omit<ModelCatalogListResponse.Model, 'entries'> {
  entries: PublicCatalogEntry[];
}

export interface PublicModelCatalogResponse
  extends Omit<ModelCatalogListResponse, 'models' | 'ungroupedEntries'> {
  models: PublicCatalogModel[];
  ungroupedEntries?: PublicCatalogEntry[];
}

export interface CatalogEntryWithModel {
  modelId: string;
  modelName: string;
  medium: CatalogMedium;
  entry: PublicCatalogEntry;
}

export function extractCatalogEndpoints(catalog: PublicModelCatalogResponse): string[] {
  const available = new Set<string>();
  const all = new Set<string>();
  for (const model of catalog.models) {
    for (const entry of model.entries) {
      all.add(entry.path);
      if (entry.state === 'available') {
        available.add(entry.path);
      }
    }
  }
  const source = available.size > 0 ? available : all;
  return Array.from(source).sort();
}

export function endpointPathToSlug(endpointPath: string): string {
  const withoutPrefix = endpointPath.replace(/^\/?v1\//, '').replace(/^\/+/, '');
  return withoutPrefix.replace(/_/g, '-');
}

export function normalizeEndpointPath(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('/v1/')) {
    return `/v1/${trimmed.slice('/v1/'.length).replace(/-/g, '_')}`;
  }
  if (trimmed.startsWith('v1/')) {
    return `/v1/${trimmed.slice('v1/'.length).replace(/-/g, '_')}`;
  }
  return `/v1/${trimmed.replace(/^\/+/, '').replace(/-/g, '_')}`;
}
