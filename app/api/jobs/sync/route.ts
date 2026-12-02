import { timingSafeEqual } from "node:crypto";
import { fetchHirebaseJobs } from "@/lib/jobs/fetchHirebaseJobs";

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret) {
    return Response.json(
      {
        success: false,
        error: "Server configuration error",
      },
      { status: 503 }
    );
  }

  const authHeader = request.headers.get("authorization");

  const providedToken =
    authHeader?.startsWith("Bearer ")
      ? authHeader.slice(7)
      : "";

  const expectedBuffer = Buffer.from(cronSecret);
  const providedBuffer = Buffer.from(providedToken);

  const authorized =
    expectedBuffer.length === providedBuffer.length &&
    timingSafeEqual(expectedBuffer, providedBuffer);

  if (!authorized) {
    return Response.json(
      {
        success: false,
        error: "Unauthorized",
      },
      { status: 401 }
    );
  }

  try {
    const result = await fetchHirebaseJobs();

    return Response.json({
      success: true,
      source: "hirebase",
      ...result,
    });
  } catch (error: unknown) {
    console.error(
      "HIREBASE JOB SYNC ERROR:",
      error
    );

    return Response.json(
      {
        success: false,
        source: "hirebase",
        error:
          error instanceof Error
            ? error.message
            : "Error sincronizando empleos Hirebase",
      },
      { status: 500 }
    );
  }
}
