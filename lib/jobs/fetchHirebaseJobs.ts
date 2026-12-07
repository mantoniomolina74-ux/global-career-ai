
import { randomUUID } from "node:crypto";
import { supabaseServer } from "@/lib/supabase-server";

type HirebaseLocation = {
  city?: string;
  region?: string;
  country?: string;
};

type HirebaseJob = {
  _id: string;
  company_name?: string;
  job_title?: string;
  description?: string;
  application_link?: string;
  location_type?: string;
  locations?: HirebaseLocation[];
  job_categories?: string[];
  requirements_summary?: string;
  date_posted?: string;
  expired?: boolean;
};

type HirebaseResponse = {
  jobs?: HirebaseJob[];
  total_count?: number;
};

type FormattedJob = {
  title: string;
  external_id: string;
  company: string | null;
  location: string;
  country: string | null;
  description: string | null;
  url: string;
  source: "hirebase";
  category: string | null;
  tags: string | null;
  industry: null;
  posted_at: string | null;
  first_seen_at?: string;
  last_seen_at: string;
  is_active: boolean;
  expired_at: string | null;
};

type ExistingJob = {
  external_id: string;
  is_active: boolean;
  expired_at: string | null;
};

type HirebaseSyncState = {
  id: string;
  source: "hirebase";
  period_start: string;
  jobs_consumed: number;
  last_posted_at: string | null;
  last_successful_sync_at: string | null;
};

type HirebaseQuotaReservation = {
  reservationId: string;
  reserved: number;
};

class HirebaseQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HirebaseQuotaExceededError";
  }
}

const HIREBASE_API_URL =
  "https://api.hirebase.org/v2/jobs/search";

const HIREBASE_SOURCE = "hirebase";
const MONTHLY_QUOTA = 500;
const PAGE_SIZE = 100;
const MAX_PAGES_PER_SYNC = 5;
const CHECKPOINT_OVERLAP_SECONDS = 1;

function getCurrentPeriodStart(date: Date): string {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();

  return new Date(Date.UTC(year, month, 1))
    .toISOString()
    .slice(0, 10);
}

function getLocation(job: HirebaseJob): {
  location: string;
  country: string | null;
} {
  const first = job.locations?.[0];

  if (!first) {
    return {
      location: job.location_type ?? "Remote",
      country: null,
    };
  }

  const parts = [
    first.city,
    first.region,
    first.country,
  ].filter(Boolean);

  return {
    location:
      parts.length > 0
        ? parts.join(", ")
        : job.location_type ?? "Remote",
    country: first.country ?? null,
  };
}

async function fetchHirebasePage(
  apiKey: string,
  page: number,
  limit: number,
  postedAfter: string | null
): Promise<HirebaseResponse> {
  const body: Record<string, unknown> = {
    location_types: [
      "Remote",
      "Hybrid",
      "In-Person",
    ],
    include_expired: "false",
    filter_incomplete_jobs: "true",
    sort_by: "date_posted",
    sort_order: "desc",
    page,
    limit,
  };

  if (postedAfter) {
    body.posted_after = postedAfter;
  }

  const response = await fetch(HIREBASE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  if (!response.ok) {
    const responseBody = await response.text();

    if (
      response.status === 429 &&
      responseBody.includes(
        "reached your plan's included usage"
      )
    ) {
      throw new HirebaseQuotaExceededError(
        `Hirebase quota agotada: ${responseBody}`
      );
    }

    throw new Error(
      `Hirebase API error ${response.status}: ${responseBody}`
    );
  }

  return (await response.json()) as HirebaseResponse;
}

function formatJob(
  job: HirebaseJob,
  now: string
): FormattedJob {
  const location = getLocation(job);

  return {
    title: job.job_title!,
    external_id: job._id,
    company: job.company_name ?? null,
    location: location.location,
    country: location.country,
    description:
      job.description ??
      job.requirements_summary ??
      null,
    url: job.application_link!,
    source: "hirebase",
    category: job.job_categories?.[0] ?? null,
    tags: Array.isArray(job.job_categories)
      ? job.job_categories.join(", ")
      : null,
    industry: null,
    posted_at: job.date_posted
      ? new Date(job.date_posted).toISOString()
      : null,
    last_seen_at: now,
    is_active: !job.expired,
    expired_at: job.expired ? now : null,
  };
}

async function persistHirebaseJobs(
  jobs: FormattedJob[],
  now: string
): Promise<number> {
  if (jobs.length === 0) {
    return 0;
  }

  const externalIds = jobs.map(
    (job) => job.external_id
  );

  const {
    data: existingRows,
    error: existingError,
  } = await supabaseServer
    .from("jobs")
    .select("external_id, is_active, expired_at")
    .eq("source", HIREBASE_SOURCE)
    .in("external_id", externalIds);

  if (existingError) {
    throw new Error(
      `Error consultando empleos Hirebase existentes: ${existingError.message}`
    );
  }

  const existingById = new Map(
    ((existingRows ?? []) as ExistingJob[]).map(
      (job) => [job.external_id, job]
    )
  );

  const newJobs = jobs.filter(
    (job) => !existingById.has(job.external_id)
  );

  const existingJobs = jobs.filter(
    (job) => existingById.has(job.external_id)
  );

  /*
   * Ignore duplicate identities if another synchronization
   * inserts the same external_id concurrently.
   * Existing records are updated separately below.
   */
  if (newJobs.length > 0) {
    const { error: insertError } =
      await supabaseServer
        .from("jobs")
        .upsert(
          newJobs.map((job) => ({
            ...job,
            first_seen_at: now,
          })),
          {
            onConflict: "source,external_id",
            ignoreDuplicates: true,
          }
        );

    if (insertError) {
      throw new Error(
        `Error insertando empleos Hirebase: ${insertError.message}`
      );
    }
  }

  for (const job of existingJobs) {
    /*
     * Ordinary Search synchronization updates descriptive
     * information only. Lifecycle fields are deliberately
     * excluded to prevent reactivation during concurrent updates.
     */
    const { error: updateError } =
      await supabaseServer
        .from("jobs")
        .update({
          title: job.title,
          company: job.company,
          location: job.location,
          country: job.country,
          description: job.description,
          url: job.url,
          category: job.category,
          tags: job.tags,
          industry: job.industry,
          posted_at: job.posted_at,
          last_seen_at: job.last_seen_at,
        })
        .eq("source", HIREBASE_SOURCE)
        .eq("external_id", job.external_id);

    if (updateError) {
      throw new Error(
        `Error actualizando empleo Hirebase ${job.external_id}: ${updateError.message}`
      );
    }
  }

  return jobs.length;
}

async function getOrCreateSyncState(
  periodStart: string
): Promise<HirebaseSyncState> {
  /*
   * Create the initial row without overwriting an existing
   * monthly counter or checkpoint.
   * Monthly rollover is handled atomically by the quota RPC.
   */
  const { error: createError } =
    await supabaseServer
      .from("hirebase_sync_state")
      .upsert(
        {
          source: HIREBASE_SOURCE,
          period_start: periodStart,
          jobs_consumed: 0,
          last_posted_at: null,
          last_successful_sync_at: null,
        },
        {
          onConflict: "source",
          ignoreDuplicates: true,
        }
      );

  if (createError) {
    throw new Error(
      `Error preparando estado de sincronización Hirebase: ${createError.message}`
    );
  }

  const {
    data: state,
    error: stateError,
  } = await supabaseServer
    .from("hirebase_sync_state")
    .select(
      "id, source, period_start, jobs_consumed, last_posted_at, last_successful_sync_at"
    )
    .eq("source", HIREBASE_SOURCE)
    .single();

  if (stateError || !state) {
    throw new Error(
      `Error consultando estado de sincronización Hirebase: ${
        stateError?.message ?? "estado no encontrado"
      }`
    );
  }

  return state as HirebaseSyncState;
}

async function reserveHirebaseQuota(
  periodStart: string,
  requested: number
): Promise<HirebaseQuotaReservation> {
  const reservationId = randomUUID();

  const { data, error } = await supabaseServer.rpc(
    "reserve_hirebase_quota",
    {
      p_reservation_id: reservationId,
      p_period_start: periodStart,
      p_requested: requested,
      p_monthly_limit: MONTHLY_QUOTA,
    }
  );

  if (error) {
    throw new Error(
      `Error reservando cuota Hirebase: ${error.message}`
    );
  }

  const reserved = Number(data);

  if (
    !Number.isInteger(reserved) ||
    reserved < 0 ||
    reserved > requested
  ) {
    throw new Error(
      "La reserva de cuota Hirebase devolvió un valor inválido."
    );
  }

  return {
    reservationId,
    reserved,
  };
}

async function settleHirebaseQuota(
  reservationId: string,
  periodStart: string,
  reserved: number,
  actual: number
): Promise<number> {
  const { data, error } = await supabaseServer.rpc(
    "settle_hirebase_quota",
    {
      p_reservation_id: reservationId,
      p_period_start: periodStart,
      p_reserved: reserved,
      p_actual: actual,
      p_monthly_limit: MONTHLY_QUOTA,
    }
  );

  if (error) {
    throw new Error(
      `Error liquidando cuota Hirebase: ${error.message}`
    );
  }

  const consumed = Number(data);

  if (
    !Number.isInteger(consumed) ||
    consumed < 0 ||
    consumed > MONTHLY_QUOTA
  ) {
    throw new Error(
      "La liquidación de cuota Hirebase devolvió un valor inválido."
    );
  }

  return consumed;
}

async function markHirebaseQuotaExhausted(
  periodStart: string
): Promise<number> {
  const { data, error } = await supabaseServer.rpc(
    "mark_hirebase_quota_exhausted",
    {
      p_period_start: periodStart,
      p_monthly_limit: MONTHLY_QUOTA,
    }
  );

  if (error) {
    throw new Error(
      `Error registrando agotamiento de cuota Hirebase: ${error.message}`
    );
  }

  const consumed = Number(data);

  if (
    !Number.isInteger(consumed) ||
    consumed < 0 ||
    consumed > MONTHLY_QUOTA
  ) {
    throw new Error(
      "El estado de cuota Hirebase devolvió un valor inválido."
    );
  }

  return consumed;
}

async function getCurrentQuotaUsage(): Promise<number> {
  const {
    data: state,
    error,
  } = await supabaseServer
    .from("hirebase_sync_state")
    .select("jobs_consumed")
    .eq("source", HIREBASE_SOURCE)
    .single();

  if (error || !state) {
    throw new Error(
      `Error consultando consumo de cuota Hirebase: ${
        error?.message ?? "estado no encontrado"
      }`
    );
  }

  return state.jobs_consumed;
}

async function updateSyncState(
  stateId: string,
  values: {
    last_posted_at?: string | null;
    last_successful_sync_at?: string | null;
  }
): Promise<void> {
  let query = supabaseServer
    .from("hirebase_sync_state")
    .update({
      ...values,
      updated_at: new Date().toISOString(),
    })
    .eq("id", stateId);

  /*
   * A slower concurrent execution must not move the
   * incremental checkpoint backwards.
   */
  if (values.last_posted_at) {
    query = query.or(
      `last_posted_at.is.null,last_posted_at.lt.${values.last_posted_at}`
    );
  }

  const { error } = await query;

  if (error) {
    throw new Error(
      `Error actualizando estado de sincronización Hirebase: ${error.message}`
    );
  }
}

function getSafeCheckpoint(
  jobs: FormattedJob[]
): string | null {
  const postedDates = jobs
    .map((job) => job.posted_at)
    .filter(
      (value): value is string =>
        typeof value === "string" &&
        !Number.isNaN(new Date(value).getTime())
    );

  if (postedDates.length === 0) {
    return null;
  }

  return postedDates.reduce(
    (latest, current) =>
      new Date(current).getTime() >
      new Date(latest).getTime()
        ? current
        : latest
  );
}

function applyCheckpointOverlap(
  checkpoint: string | null
): string | null {
  if (!checkpoint) {
    return null;
  }

  const timestamp = new Date(checkpoint).getTime();

  if (Number.isNaN(timestamp)) {
    return null;
  }

  return new Date(
    timestamp - CHECKPOINT_OVERLAP_SECONDS * 1000
  ).toISOString();
}

export async function fetchHirebaseJobs() {
  const apiKey = process.env.HIREBASE_API_KEY;

  if (!apiKey) {
    throw new Error(
      "HIREBASE_API_KEY no está configurada."
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const periodStart = getCurrentPeriodStart(now);

  const state = await getOrCreateSyncState(
    periodStart
  );

  let page = 1;
  let fetched = 0;
  let stored = 0;
  let totalCount = 0;
  let quotaStopped = false;
  let providerQuotaExhausted = false;
  let syncCompleted = false;

  let latestPostedAt = state.last_posted_at;

  const postedAfter = applyCheckpointOverlap(
    state.last_posted_at
  );

  try {
    while (page <= MAX_PAGES_PER_SYNC) {
      const requestedLimit = PAGE_SIZE;

      /*
       * Reserve quota atomically before each provider request.
       */
      const reservation = await reserveHirebaseQuota(
        periodStart,
        requestedLimit
      );

      const reserved = reservation.reserved;

      if (reserved === 0) {
        quotaStopped = true;
        break;
      }

      let data: HirebaseResponse;

      try {
        data = await fetchHirebasePage(
          apiKey,
          page,
          reserved,
          postedAfter
        );
      } catch (error: unknown) {
        if (
          error instanceof HirebaseQuotaExceededError
        ) {
          /*
           * Provider exhaustion is authoritative.
           * Mark the local quota exhausted first.
           * Settlement then closes the reservation ledger
           * without releasing any quota.
           */
          await markHirebaseQuotaExhausted(
            periodStart
          );

          await settleHirebaseQuota(
            reservation.reservationId,
            periodStart,
            reserved,
            reserved
          );

          providerQuotaExhausted = true;
          quotaStopped = true;
          break;
        }

        /*
         * For an uncertain provider failure, retain the
         * reservation conservatively. Do not release quota
         * that the provider may have consumed.
         */
        throw error;
      }

      const jobs = Array.isArray(data.jobs)
        ? data.jobs
        : [];

      /*
       * Never accept a provider response larger than the
       * quota reserved for this request.
       */
      if (jobs.length > reserved) {
        await markHirebaseQuotaExhausted(
          periodStart
        );

        await settleHirebaseQuota(
          reservation.reservationId,
          periodStart,
          reserved,
          reserved
        );

        throw new Error(
          "Hirebase devolvió más empleos que la cuota reservada."
        );
      }

      /*
       * Settle immediately after receiving the provider response.
       * Invalid records still count toward provider usage.
       */
      await settleHirebaseQuota(
        reservation.reservationId,
        periodStart,
        reserved,
        jobs.length
      );

      totalCount =
        data.total_count ?? totalCount;

      if (jobs.length === 0) {
        syncCompleted = true;
        break;
      }

      fetched += jobs.length;

      const formattedJobs = jobs
        .filter(
          (job) =>
            job._id &&
            job.job_title &&
            job.application_link
        )
        .map((job) => formatJob(job, nowIso));

      const pageCheckpoint = getSafeCheckpoint(
        formattedJobs
      );

      if (
        pageCheckpoint &&
        (!latestPostedAt ||
          new Date(pageCheckpoint).getTime() >
            new Date(latestPostedAt).getTime())
      ) {
        latestPostedAt = pageCheckpoint;
      }

      stored += await persistHirebaseJobs(
        formattedJobs,
        nowIso
      );

      if (jobs.length < reserved) {
        syncCompleted = true;
        break;
      }

      if (
        totalCount > 0 &&
        fetched >= totalCount
      ) {
        syncCompleted = true;
        break;
      }

      page += 1;
    }
  } catch (error: unknown) {
    throw error;
  }

  if (syncCompleted) {
    await updateSyncState(state.id, {
      last_posted_at:
        latestPostedAt ?? state.last_posted_at,
      last_successful_sync_at: nowIso,
    });
  }

  const consumed = await getCurrentQuotaUsage();
  const remaining = Math.max(
    MONTHLY_QUOTA - consumed,
    0
  );

  return {
    fetched,
    stored,
    total_count: totalCount || fetched,
    pages: page,
    max_pages: MAX_PAGES_PER_SYNC,
    quota: {
      monthly_limit: MONTHLY_QUOTA,
      consumed,
      remaining,
      provider_confirmed_exhaustion:
        providerQuotaExhausted,
    },
    incremental: {
      checkpoint: syncCompleted
        ? latestPostedAt ?? state.last_posted_at
        : state.last_posted_at,
      applied: Boolean(postedAfter),
      completed: syncCompleted,
    },
    ...(quotaStopped
      ? {
          message: providerQuotaExhausted
            ? "Hirebase confirmó que la cuota del proveedor está agotada."
            : "Se alcanzó el saldo disponible de la cuota local de sincronización.",
        }
      : {}),
  };
}
