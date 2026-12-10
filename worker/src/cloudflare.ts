import { BaseUsage } from "cloudflare/resources/billing/usage";
import { createClient } from "cloudflare/tree-shakable";
import { z } from "zod";

import {
  classifyR2Operation,
  safeSum,
  sumLatestStoragePoints,
  type StoragePoint,
  type TimeWindows,
} from "./lib/metrics";
import { loadCachedJson, type ResponseCache } from "./cache";

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const CLOUDFLARE_GRAPHQL = `${CLOUDFLARE_API}/graphql`;
const REQUEST_TIMEOUT_MS = 15_000;
const GRAPHQL_GROUP_LIMIT = 10_000;
const STORAGE_DATASETS = new Set([
  "kvStorageAdaptiveGroups",
  "d1StorageAdaptiveGroups",
  "r2StorageAdaptiveGroups",
]);
const REST_PAGE_SIZE = 100;
const MAX_REST_PAGES = 250;
const PAGES_REST_PAGE_SIZE = 10;
const PAGES_PROJECT_CONCURRENCY = 5;
const BILLABLE_USAGE_CACHE_TTL_SECONDS = 60 * 60;

const numberSchema = z.number().finite();
const dateTimeSchema = z.iso.datetime({ offset: true });
const graphQlEnvelopeSchema = z.object({
  data: z
    .object({
      viewer: z.object({
        accounts: z.array(z.record(z.string(), z.unknown())),
      }),
    })
    .nullable()
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
      }),
    )
    .nullable()
    .optional(),
});

const restEnvelopeSchema = z.object({
  success: z.boolean(),
  errors: z
    .array(
      z.object({
        code: z.number().optional(),
        message: z.string(),
      }),
    )
    .optional(),
  result: z.unknown(),
  result_info: z
    .object({
      page: z.number().optional(),
      per_page: z.number().optional(),
      total_pages: z.number().optional(),
      count: z.number().optional(),
      total_count: z.number().optional(),
    })
    .optional(),
});

const workersGroupSchema = z.object({
  sum: z.object({
    requests: numberSchema,
    errors: numberSchema.optional(),
  }),
  dimensions: z
    .object({
      scriptName: z.string().nullable().optional(),
    })
    .optional(),
});

const operationGroupSchema = z.object({
  sum: z.object({ requests: numberSchema }),
  dimensions: z.object({
    actionType: z.string(),
  }),
});

const r2OperationGroupSchema = operationGroupSchema.extend({
  dimensions: operationGroupSchema.shape.dimensions.extend({
    storageClass: z.string().nullish(),
  }),
});

const queueGroupSchema = z.object({
  sum: z.object({ billableOperations: numberSchema }),
  dimensions: z
    .object({
      actionType: z.string().optional(),
    })
    .optional(),
});

const kvStorageGroupSchema = z.object({
  max: z.object({
    byteCount: numberSchema,
    keyCount: numberSchema.optional(),
  }),
  dimensions: z.object({
    namespaceId: z.string(),
    date: z.string(),
  }),
});

const d1AnalyticsGroupSchema = z.object({
  sum: z.object({
    rowsRead: numberSchema,
    rowsWritten: numberSchema,
  }),
});

const d1StorageGroupSchema = z.object({
  max: z.object({ databaseSizeBytes: numberSchema }),
  dimensions: z.object({
    databaseId: z.string(),
    date: z.string(),
  }),
});

const r2StorageGroupSchema = z.object({
  max: z.object({
    payloadSize: numberSchema,
    metadataSize: numberSchema.optional(),
    objectCount: numberSchema.optional(),
  }),
  dimensions: z.object({
    bucketName: z.string(),
    datetime: z.string(),
    storageClass: z.string().nullish(),
  }),
});

const pagesProjectSchema = z.object({ name: z.string() });
const pagesDeploymentSchema = z.object({
  created_on: z.string(),
  is_skipped: z.boolean().optional(),
  deployment_trigger: z
    .object({
      type: z.string().optional(),
    })
    .optional(),
});

const billableUsageInfoSchema = z.object({
  covered: z.boolean(),
  subscriptions: z.array(
    z.object({
      id: z.string(),
      billing_cycle_anchor_timestamp: dateTimeSchema,
      start_timestamp: dateTimeSchema,
      end_timestamp: dateTimeSchema.optional(),
    }),
  ),
});

const billableUsageRowSchema = z.object({
  BilledCost: numberSchema,
  BillingAccountId: z.string(),
  BillingAccountName: z.string().nullable(),
  BillingCurrency: z.string(),
  BillingPeriodStart: dateTimeSchema,
  ChargeCategory: z.literal("Usage"),
  ChargeClass: z.string().nullable(),
  ChargeDescription: z.string().nullable(),
  ChargePeriodEnd: dateTimeSchema,
  ChargePeriodStart: dateTimeSchema,
  ConsumedQuantity: numberSchema,
  ConsumedUnit: z.string(),
  ContractedCost: numberSchema,
  CumulatedContractedCost: numberSchema,
  CumulatedPricingQuantity: numberSchema,
  EffectiveCost: numberSchema,
  HostProviderName: z.string(),
  InvoiceIssuerName: z.string(),
  ListCost: numberSchema,
  PricingQuantity: numberSchema,
  PricingUnit: z.string(),
  ServiceName: z.string(),
  ServiceProviderName: z.string(),
  ServiceFamilyName: z.string().optional(),
  SubscriptionId: z.string().nullable().optional(),
  ZoneId: z.string().nullable().optional(),
  ZoneName: z.string().nullable().optional(),
});

const billableUsageRawSchema = billableUsageInfoSchema.extend({
  rows: z.array(billableUsageRowSchema),
});

export class CloudflareApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CloudflareApiError";
  }
}

export interface CloudflareClientOptions {
  accountId: string;
  apiToken: string;
  fetcher?: typeof fetch;
  cache?: ResponseCache;
  cacheOrigin?: string;
}

export interface WorkersUsageRaw {
  requests: number;
  errors: number;
  scripts: number;
}

export interface KvUsageRaw {
  reads: number;
  writes: number;
  deletes: number;
  lists: number;
  otherOperations: number;
  storageBytes: number;
}

export interface D1UsageRaw {
  rowsRead: number;
  rowsWritten: number;
  storageBytes: number;
}

export interface R2OperationUsage {
  total: number;
  standard: number;
  standardComplete: boolean;
}

export interface R2UsageRaw {
  classA: R2OperationUsage;
  classB: R2OperationUsage;
  freeOperations: number;
  unknownOperations: number;
  storageBytes: number;
}

export interface QueueUsageRaw {
  billableOperations: number;
}

export interface PagesUsageRaw {
  builds: number;
  projectsChecked: number;
  partial: boolean;
  failedProjects: number;
}

export type BillableUsageRaw = z.infer<typeof billableUsageRawSchema>;

export class CloudflareClient {
  readonly #accountId: string;
  readonly #apiToken: string;
  readonly #fetcher: typeof fetch;
  readonly #billingUsage: BaseUsage;
  readonly #cache: ResponseCache | null;
  readonly #billingCacheKey: string;

  constructor(options: CloudflareClientOptions) {
    this.#accountId = options.accountId;
    this.#apiToken = options.apiToken;
    this.#fetcher = (options.fetcher ?? fetch).bind(globalThis);
    this.#cache = options.cache ?? null;
    this.#billingCacheKey = new URL(
      `/__internal/cache/v1/billable-usage/${encodeURIComponent(options.accountId)}`,
      options.cacheOrigin ?? CLOUDFLARE_API,
    ).toString();
    this.#billingUsage = createClient({
      resources: [BaseUsage],
      apiToken: options.apiToken,
      fetch: this.#fetcher,
      timeout: 8_000,
      maxRetries: 1,
      logLevel: "off",
    }).billing.usage;
  }

  async getWorkersUsage(windows: TimeWindows, signal?: AbortSignal): Promise<WorkersUsageRaw> {
    const groups = await this.#graphQlGroups(
      `query WorkersUsage($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            workersInvocationsAdaptive(
              limit: ${GRAPHQL_GROUP_LIMIT}
              filter: { datetime_geq: $start, datetime_lt: $end }
            ) {
              sum { requests errors }
              dimensions { scriptName }
            }
          }
        }
      }`,
      "workersInvocationsAdaptive",
      { accountTag: this.#accountId, start: windows.dayStart, end: windows.dayEnd },
      workersGroupSchema,
      signal,
    );

    return {
      requests: safeSum(groups.map((group) => group.sum.requests)),
      errors: safeSum(groups.map((group) => group.sum.errors ?? 0)),
      scripts: new Set(
        groups
          .map((group) => group.dimensions?.scriptName)
          .filter((name): name is string => Boolean(name)),
      ).size,
    };
  }

  async getKvUsage(windows: TimeWindows, signal?: AbortSignal): Promise<KvUsageRaw> {
    const [operations, storage] = await Promise.all([
      this.#graphQlGroups(
        `query KvOperations($accountTag: String!, $start: Time!, $end: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              kvOperationsAdaptiveGroups(
                limit: ${GRAPHQL_GROUP_LIMIT}
                filter: { datetime_geq: $start, datetime_lt: $end }
              ) {
                sum { requests }
                dimensions { actionType }
              }
            }
          }
        }`,
        "kvOperationsAdaptiveGroups",
        { accountTag: this.#accountId, start: windows.dayStart, end: windows.dayEnd },
        operationGroupSchema,
        signal,
      ),
      this.#graphQlGroups(
        `query KvStorage($accountTag: String!, $start: Date!, $end: Date!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              kvStorageAdaptiveGroups(
                limit: ${GRAPHQL_GROUP_LIMIT}
                filter: { date_geq: $start, date_leq: $end }
              ) {
                max { byteCount keyCount }
                dimensions { namespaceId date }
              }
            }
          }
        }`,
        "kvStorageAdaptiveGroups",
        {
          accountTag: this.#accountId,
          start: windows.storageStartDate,
          end: windows.todayDate,
        },
        kvStorageGroupSchema,
        signal,
      ),
    ]);

    const counts = new Map<string, number>();
    for (const group of operations) {
      counts.set(
        group.dimensions.actionType,
        (counts.get(group.dimensions.actionType) ?? 0) + group.sum.requests,
      );
    }
    const known = new Set(["read", "write", "delete", "list"]);
    const normalized = new Map<string, number>();
    for (const [action, count] of counts) {
      normalized.set(action.toLowerCase(), count);
    }

    return {
      reads: normalized.get("read") ?? 0,
      writes: normalized.get("write") ?? 0,
      deletes: normalized.get("delete") ?? 0,
      lists: normalized.get("list") ?? 0,
      otherOperations: safeSum(
        [...normalized.entries()]
          .filter(([action]) => !known.has(action))
          .map(([, count]) => count),
      ),
      storageBytes: sumLatestStoragePoints(
        storage.map((group) => ({
          entity: group.dimensions.namespaceId,
          timestamp: group.dimensions.date,
          value: group.max.byteCount,
        })),
      ),
    };
  }

  async getD1Usage(windows: TimeWindows, signal?: AbortSignal): Promise<D1UsageRaw> {
    const [operations, storage] = await Promise.all([
      this.#graphQlGroups(
        `query D1Operations($accountTag: String!, $start: Time!, $end: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              d1AnalyticsAdaptiveGroups(
                limit: ${GRAPHQL_GROUP_LIMIT}
                filter: { datetime_geq: $start, datetime_lt: $end }
              ) {
                sum { rowsRead rowsWritten }
              }
            }
          }
        }`,
        "d1AnalyticsAdaptiveGroups",
        { accountTag: this.#accountId, start: windows.dayStart, end: windows.dayEnd },
        d1AnalyticsGroupSchema,
        signal,
      ),
      this.#graphQlGroups(
        `query D1Storage($accountTag: String!, $start: Date!, $end: Date!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              d1StorageAdaptiveGroups(
                limit: ${GRAPHQL_GROUP_LIMIT}
                filter: { date_geq: $start, date_leq: $end }
              ) {
                max { databaseSizeBytes }
                dimensions { databaseId date }
              }
            }
          }
        }`,
        "d1StorageAdaptiveGroups",
        {
          accountTag: this.#accountId,
          start: windows.storageStartDate,
          end: windows.todayDate,
        },
        d1StorageGroupSchema,
        signal,
      ),
    ]);

    return {
      rowsRead: safeSum(operations.map((group) => group.sum.rowsRead)),
      rowsWritten: safeSum(operations.map((group) => group.sum.rowsWritten)),
      storageBytes: sumLatestStoragePoints(
        storage.map((group) => ({
          entity: group.dimensions.databaseId,
          timestamp: group.dimensions.date,
          value: group.max.databaseSizeBytes,
        })),
      ),
    };
  }

  async getR2Usage(windows: TimeWindows, signal?: AbortSignal): Promise<R2UsageRaw> {
    const [operations, storage] = await Promise.all([
      this.#graphQlGroups(
        `query R2Operations($accountTag: String!, $start: Time!, $end: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              r2OperationsAdaptiveGroups(
                limit: ${GRAPHQL_GROUP_LIMIT}
                filter: { datetime_geq: $start, datetime_lt: $end }
              ) {
                sum { requests }
                dimensions { actionType storageClass }
              }
            }
          }
        }`,
        "r2OperationsAdaptiveGroups",
        {
          accountTag: this.#accountId,
          start: windows.monthStart,
          end: windows.asOf,
        },
        r2OperationGroupSchema,
        signal,
      ),
      this.#graphQlGroups(
        `query R2Storage($accountTag: String!, $start: Time!, $end: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              r2StorageAdaptiveGroups(
                limit: ${GRAPHQL_GROUP_LIMIT}
                filter: { datetime_geq: $start, datetime_leq: $end }
              ) {
                max { payloadSize metadataSize objectCount }
                dimensions { bucketName datetime storageClass }
              }
            }
          }
        }`,
        "r2StorageAdaptiveGroups",
        {
          accountTag: this.#accountId,
          start: new Date(Date.parse(windows.asOf) - 24 * 60 * 60 * 1_000).toISOString(),
          end: windows.asOf,
        },
        r2StorageGroupSchema,
        signal,
      ),
    ]);

    const totals = { "class-a": 0, "class-b": 0, free: 0, unknown: 0 };
    const standard = { ...totals };
    const unassigned = { ...totals };
    for (const { dimensions, sum } of operations) {
      const action = classifyR2Operation(dimensions.actionType);
      totals[action] += sum.requests;
      if (dimensions.storageClass === "Standard") {
        standard[action] += sum.requests;
      } else if (dimensions.storageClass !== "InfrequentAccess") {
        unassigned[action] += sum.requests;
      }
    }

    const operationUsage = (action: "class-a" | "class-b"): R2OperationUsage => ({
      total: totals[action],
      standard: standard[action],
      standardComplete: unassigned[action] === 0 && unassigned.unknown === 0 && standard.unknown === 0,
    });

    const storagePoints: StoragePoint[] = storage.map((group) => ({
      entity: JSON.stringify([group.dimensions.bucketName, group.dimensions.storageClass]),
      timestamp: group.dimensions.datetime,
      value: group.max.payloadSize + (group.max.metadataSize ?? 0),
    }));

    return {
      classA: operationUsage("class-a"),
      classB: operationUsage("class-b"),
      freeOperations: totals.free,
      unknownOperations: totals.unknown,
      storageBytes: sumLatestStoragePoints(storagePoints),
    };
  }

  async getQueueUsage(windows: TimeWindows, signal?: AbortSignal): Promise<QueueUsageRaw> {
    const groups = await this.#graphQlGroups(
      `query QueueOperations($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            queueMessageOperationsAdaptiveGroups(
              limit: ${GRAPHQL_GROUP_LIMIT}
              filter: { datetime_geq: $start, datetime_lt: $end }
            ) {
              sum { billableOperations }
              dimensions { actionType }
            }
          }
        }
      }`,
      "queueMessageOperationsAdaptiveGroups",
      { accountTag: this.#accountId, start: windows.dayStart, end: windows.dayEnd },
      queueGroupSchema,
      signal,
    );

    return {
      billableOperations: safeSum(
        groups.map((group) => group.sum.billableOperations),
      ),
    };
  }

  async getPagesUsage(windows: TimeWindows, signal?: AbortSignal): Promise<PagesUsageRaw> {
    const projectsResult = await this.#restList(
      `/accounts/${encodeURIComponent(this.#accountId)}/pages/projects`,
      pagesProjectSchema,
      { maxPages: 5, perPage: PAGES_REST_PAGE_SIZE },
      signal,
    );
    const projects = projectsResult.items;
    const projectResults = await mapSettledWithConcurrency(
      projects,
      PAGES_PROJECT_CONCURRENCY,
      async (project) => {
        const deploymentsResult = await this.#restList(
          `/accounts/${encodeURIComponent(this.#accountId)}/pages/projects/${encodeURIComponent(project.name)}/deployments`,
          pagesDeploymentSchema,
          {
            perPage: PAGES_REST_PAGE_SIZE,
            stopWhen: (deployments) =>
              deployments.some(
                (deployment) => deployment.created_on < windows.monthStart,
              ),
          },
          signal,
        );
        const builds = deploymentsResult.items.filter((deployment) => {
          const trigger = deployment.deployment_trigger?.type;
          return (
            !deployment.is_skipped &&
            trigger !== "ad_hoc" &&
            deployment.created_on >= windows.monthStart &&
            deployment.created_on < windows.monthEnd
          );
        }).length;
        return {
          builds,
          partial: !deploymentsResult.complete,
        };
      },
      signal,
    );

    let builds = 0;
    let failedProjects = 0;
    let partial = !projectsResult.complete;
    for (const result of projectResults) {
      if (result.status === "fulfilled") {
        builds += result.value.builds;
        partial ||= result.value.partial;
      } else {
        failedProjects += 1;
        partial = true;
      }
    }

    return {
      builds,
      projectsChecked: projects.length,
      partial,
      failedProjects,
    };
  }

  async getBillableUsage(signal?: AbortSignal): Promise<BillableUsageRaw> {
    signal?.throwIfAborted();
    return loadCachedJson({
      cache: this.#cache,
      key: this.#billingCacheKey,
      source: "billable_usage_v1",
      ttlSeconds: BILLABLE_USAGE_CACHE_TTL_SECONDS,
      schema: billableUsageRawSchema,
      load: async () => {
        signal?.throwIfAborted();
        const requestOptions = signal ? { signal } : undefined;
        const info = billableUsageInfoSchema.parse(
          await this.#billingUsage.getAccountUsageInfoV1({
            account_id: this.#accountId,
          }, requestOptions),
        );
        if (!info.covered) return { ...info, rows: [] };

        signal?.throwIfAborted();
        const rows = z.array(billableUsageRowSchema).parse(
          await this.#billingUsage.getAccountUsageV1({
            account_id: this.#accountId,
          }, requestOptions),
        );
        return { ...info, rows };
      },
    });
  }

  async #graphQlGroups<T extends z.ZodType>(
    query: string,
    dataset: string,
    variables: Record<string, string>,
    groupSchema: T,
    signal?: AbortSignal,
  ): Promise<Array<z.infer<T>>> {
    signal?.throwIfAborted();
    const response = await this.#fetcher(CLOUDFLARE_GRAPHQL, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify({ query, variables }),
      signal: requestSignal(signal),
    });
    const body = graphQlEnvelopeSchema.parse(await parseJson(response));
    if (!response.ok) {
      throw new CloudflareApiError(
        `GraphQL 请求失败（HTTP ${response.status}）`,
        response.status,
      );
    }
    if (body.errors?.length) {
      throw new CloudflareApiError(
        `GraphQL 拒绝了查询：${sanitizeMessage(body.errors[0]?.message)}`,
      );
    }
    const account = body.data?.viewer.accounts[0];
    if (!account) throw new CloudflareApiError("GraphQL 未返回目标账户");
    const groups = z.array(groupSchema).parse(account[dataset]);
    if (STORAGE_DATASETS.has(dataset) && groups.length >= GRAPHQL_GROUP_LIMIT) {
      throw new CloudflareApiError(
        "存储查询达到返回上限，无法确认数据完整性；暂不计算账户存储额度",
      );
    }
    return groups;
  }

  async #rest(
    path: string,
    signal?: AbortSignal,
  ): Promise<{
    result: unknown;
    resultInfo: z.infer<typeof restEnvelopeSchema>["result_info"];
  }> {
    signal?.throwIfAborted();
    const response = await this.#fetcher(`${CLOUDFLARE_API}${path}`, {
      headers: this.#headers(),
      signal: requestSignal(signal),
    });
    const body = restEnvelopeSchema.parse(await parseJson(response));
    if (!response.ok || !body.success) {
      const detail = sanitizeMessage(body.errors?.[0]?.message);
      throw new CloudflareApiError(
        detail
          ? `Cloudflare API 请求失败：${detail}`
          : `Cloudflare API 请求失败（HTTP ${response.status}）`,
        response.status,
      );
    }
    return { result: body.result, resultInfo: body.result_info };
  }

  async #restList<T>(
    path: string,
    itemSchema: z.ZodType<T>,
    options: {
      maxPages?: number;
      perPage?: number;
      stopWhen?: (items: T[]) => boolean;
    } = {},
    signal?: AbortSignal,
  ): Promise<{ items: T[]; complete: boolean }> {
    const items: T[] = [];
    const maxPages = options.maxPages ?? MAX_REST_PAGES;
    const perPage = options.perPage ?? REST_PAGE_SIZE;

    for (let page = 1; page <= maxPages; page += 1) {
      signal?.throwIfAborted();
      const response = await this.#rest(
        withPagination(path, page, perPage),
        signal,
      );
      const pageItems = z.array(itemSchema).parse(response.result);
      items.push(...pageItems);

      if (options.stopWhen?.(pageItems)) {
        return { items, complete: true };
      }

      const resultInfo = response.resultInfo;
      const totalPages = resultInfo?.total_pages;
      const totalCount = resultInfo?.total_count;
      const reportedPageSize = resultInfo?.per_page ?? perPage;
      const hasNextPage =
        totalPages !== undefined
          ? page < totalPages
          : totalCount !== undefined
            ? items.length < totalCount
            : reportedPageSize > 0 && pageItems.length >= reportedPageSize;
      if (!hasNextPage || pageItems.length === 0) {
        return { items, complete: true };
      }
    }

    return { items, complete: false };
  }

  #headers(): Headers {
    return new Headers({
      Authorization: `Bearer ${this.#apiToken}`,
      "Content-Type": "application/json",
      "User-Agent": "cloudflare-usage-guard/0.1",
    });
  }
}

async function parseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new CloudflareApiError(
      `Cloudflare API 返回了无效 JSON（HTTP ${response.status}）`,
      response.status,
    );
  }
}

function withPagination(path: string, page: number, perPage: number): string {
  const url = new URL(path, CLOUDFLARE_API);
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", String(perPage));
  return `${url.pathname}${url.search}`;
}

async function mapSettledWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  map: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = [];

  for (let start = 0; start < items.length; start += concurrency) {
    signal?.throwIfAborted();
    const batch = items.slice(start, start + concurrency);
    results.push(...(await Promise.allSettled(batch.map(map))));
  }

  return results;
}

function sanitizeMessage(message: string | undefined): string {
  return (message ?? "").replace(/[\r\n]+/g, " ").slice(0, 180);
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
