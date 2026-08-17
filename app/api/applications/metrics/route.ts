import { NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";

type MetricRange = {
  label: string;
  start: string;
  end: string;
};

function parseTimezoneOffset(value: string | null) {
  const offset = Number.parseInt(value || "0", 10);
  return Number.isFinite(offset) ? Math.min(840, Math.max(-840, offset)) : 0;
}

function utcLabel(date: Date, options: Intl.DateTimeFormatOptions) {
  return date.toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
}

function buildMetricRanges(timezoneOffsetMinutes: number) {
  const minute = 60_000;
  const day = 24 * 60 * minute;
  const localNow = new Date(Date.now() - timezoneOffsetMinutes * minute);
  const today = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate(),
  );
  const toUtcIso = (localTimestamp: number) =>
    new Date(localTimestamp + timezoneOffsetMinutes * minute).toISOString();

  const daily: MetricRange[] = Array.from({ length: 7 }, (_, index) => {
    const startTimestamp = today - (6 - index) * day;
    const labelDate = new Date(startTimestamp);
    return {
      label: utcLabel(labelDate, { weekday: "short" }),
      start: toUtcIso(startTimestamp),
      end: toUtcIso(startTimestamp + day),
    };
  });

  const todayDate = new Date(today);
  const daysSinceMonday = (todayDate.getUTCDay() + 6) % 7;
  const thisWeekStart = today - daysSinceMonday * day;
  const weekly: MetricRange[] = Array.from({ length: 8 }, (_, index) => {
    const startTimestamp = thisWeekStart - (7 - index) * 7 * day;
    return {
      label: utcLabel(new Date(startTimestamp), { month: "short", day: "numeric" }),
      start: toUtcIso(startTimestamp),
      end: toUtcIso(startTimestamp + 7 * day),
    };
  });

  const year = localNow.getUTCFullYear();
  const month = localNow.getUTCMonth();
  const monthly: MetricRange[] = Array.from({ length: 6 }, (_, index) => {
    const startDate = new Date(Date.UTC(year, month - (5 - index), 1));
    const endDate = new Date(Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth() + 1,
      1,
    ));
    return {
      label: utcLabel(startDate, { month: "short" }),
      start: toUtcIso(startDate.getTime()),
      end: toUtcIso(endDate.getTime()),
    };
  });

  return { daily, weekly, monthly };
}

export async function GET(request: Request) {
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const timezoneOffset = parseTimezoneOffset(
    new URL(request.url).searchParams.get("timezoneOffset"),
  );
  const ranges = buildMetricRanges(timezoneOffset);

  const countRange = async (range: MetricRange) => {
    const { count, error } = await supabase
      .from("applications")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
      .gte("created_at", range.start)
      .lt("created_at", range.end);
    if (error) throw error;
    return { label: range.label, count: count || 0 };
  };

  try {
    const [totalResult, appliedResult, generatedResult, daily, weekly, monthly] = await Promise.all([
      supabase
        .from("applications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id),
      supabase
        .from("applications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .eq("is_closed", false)
        .eq("status", "Applied"),
      supabase
        .from("applications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .eq("is_closed", false)
        .in("status", ["Generated", "Downloaded"]),
      Promise.all(ranges.daily.map(countRange)),
      Promise.all(ranges.weekly.map(countRange)),
      Promise.all(ranges.monthly.map(countRange)),
    ]);

    const error = totalResult.error || appliedResult.error || generatedResult.error;
    if (error) throw error;

    return NextResponse.json({
      success: true,
      data: {
        total: totalResult.count || 0,
        applied: appliedResult.count || 0,
        generated: generatedResult.count || 0,
        charts: { daily, weekly, monthly },
      },
    }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return failure("Failed to load application metrics.", 500, error);
  }
}
