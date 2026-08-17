"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Users, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import Navbar from "@/components/navbar";
import Sidebar from "@/components/sidebar";
import { RefreshCw } from "lucide-react";
import SystemInitializingOverlay from "@/components/loading";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import CustomTable from "@/components/custom-table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "react-toastify";
import { notifyApplicationQueue } from "@/lib/resume/queue-client";

const APPLICATION_POLL_INTERVAL_MS = 30_000;
const APPLICATION_PAGE_SIZE = 20;

function getApplicationDateBounds(rawDate: string) {
  if (!rawDate) return null;
  const [year, month, day] = rawDate.split("-").map(Number);
  if (!year || !month || !day) return null;

  const start = new Date(year, month - 1, day);
  const end = new Date(year, month - 1, day + 1);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;

  return { dateFrom: start.toISOString(), dateTo: end.toISOString() };
}

function formatApplicationDate(rawDate?: string | null) {
  if (!rawDate) {
    return "N/A";
  }

  const date = new Date(rawDate);
  if (Number.isNaN(date.getTime())) {
    return "N/A";
  }

  return date
    .toLocaleString("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
    .replace(",", "");
}

function updateIsStale(updatedAt?: string | null) {
  const lastUpdate = Date.parse(updatedAt || "");
  return Number.isFinite(lastUpdate) && Date.now() - lastUpdate >= 6 * 60 * 1000;
}

function processingIsStale(row: { status?: string; updatedAt?: string | null }) {
  return row.status === "Generating" && updateIsStale(row.updatedAt);
}

function getApplicationDisplayStatus(row: { status?: string; is_closed?: boolean }) {
  return row.is_closed ? "Expired" : row.status || "";
}

export default function Applications() {
  const panelClassName =
    "border border-white/8 bg-[#121821]/88 shadow-[0_24px_80px_rgba(0,0,0,0.24)] backdrop-blur-md";
  const fieldClassName =
    "rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-cyan-400/25 focus:border-cyan-400/35";
  const modalClassName =
    "sm:max-w-md border border-white/10 bg-[#151c26] text-slate-100 shadow-[0_28px_90px_rgba(0,0,0,0.42)]";
  const modalPrimaryButtonClassName =
    "border-white/10 bg-white/[0.05] text-slate-100 hover:bg-white/[0.08] hover:text-white";
  const modalSecondaryButtonClassName =
    "bg-white/[0.06] text-slate-100 hover:bg-white/[0.1]";
  const [isLoading, setIsLoading] = useState(true);
  const [applications, setApplications] = useState<any[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalApplications, setTotalApplications] = useState(0);
  const [activeApplicationIds, setActiveApplicationIds] = useState<string[]>([]);
  const [exportingFormat, setExportingFormat] = useState<"json" | "links" | null>(null);
  const [loadError, setLoadError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const [pendingApp, setPendingApp] = useState<{
    id: string;
    url: string;
  } | null>(null);
  const [confirmingDecision, setConfirmingDecision] = useState<"apply" | "expired" | null>(null);
  const [restoreAppId, setRestoreAppId] = useState<string | undefined>();
  const [confirmDelOpen, setConfirmDelOpen] = useState(false);
  const [pendingDelApp, setPendingDelApp] = useState<string>('')
  const [driveUploadingIds, setDriveUploadingIds] = useState<Set<string>>(new Set());
  const applicationsRequestRef = useRef<Promise<any[]> | null>(null);
  const applicationsRequestSequenceRef = useRef(0);
  const activeApplicationActionsRef = useRef(0);
  const applicationActionsIdleWaitersRef = useRef<Array<() => void>>([]);

  // ------------------------
  // State for Filters
  // ------------------------
  const [filterCompany, setFilterCompany] = useState("");
  const [debouncedCompany, setDebouncedCompany] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterDate, setFilterDate] = useState("");

  const filtersAreActive = Boolean(debouncedCompany || filterStatus || filterDate);

  async function handleCopyDescription(appId: string) {
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(
        `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${appId}/detail`,
        {
          headers: {
            "Content-Type": "application/json",
            ...(token && { Authorization: `Bearer ${token}` }),
          },
        },
      );
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success) {
        throw new Error(data?.message || data?.error || "Description could not be loaded.");
      }

      await navigator.clipboard.writeText(data.data?.description || "");
      toast.success("Job description copied.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Description could not be copied.");
    }
  }

  // ------------------------
  // Table Columns
  // ------------------------
  const columns = [
    {
      header: "NO",
      accessorKey: "no",
      cell: (_row: any, index: number) => (
        <div className="text-center">{index + 1}</div>
      ),
    },
    {
      header: "Job URL",
      accessorKey: "job_url",
      cell: (row: any) => (
        <div className="max-w-60 truncate text-center" title={row.job_url}>
          <a href={row.job_url} target="_blank" rel="noopener noreferrer">
            {row.job_url}
          </a>
        </div>
      ),
    },
    {
      header: "Status",
      accessorKey: "status",
      cell: (row: any) => {
        const displayStatus = getApplicationDisplayStatus(row);
        let color = "bg-gray-500"; // fallback color

        switch (displayStatus) {
          case "Pending":
            color = "bg-yellow-500"; // yellow for pending
            break;
          case "Generating":
            color = "bg-orange-500";
            break;
          case "Generated":
            color = "bg-purple-500"; // purple for generated
            break;
          case "Downloaded":
            color = "bg-blue-500"; // blue for downloaded
            break;
          case "Applied":
            color = "bg-green-500"; // green for applied
            break;
          case "Expired":
            color = "bg-rose-700";
            break;
          case "Failed":
            color = "bg-red-600";
            break;
          default:
            color = "bg-gray-500"; // unknown status
        }

        return (
          <div className="text-center">
            <Badge className={`${color} text-white`}>{displayStatus}</Badge>
            {displayStatus === "Failed" && row.generationError && (
              <details className="mx-auto mt-1 max-w-72 text-left text-xs text-red-300">
                <summary className="cursor-pointer select-none text-center underline underline-offset-2">
                  View error
                </summary>
                <p className="mt-1 whitespace-normal break-words rounded bg-red-950/40 p-2">
                  {row.generationError}
                </p>
              </details>
            )}
          </div>
        );
      },
    },
    {
      header: "Resume",
      accessorKey: "resumeWordPath",
      cell: (row: any) => {
        if (!row.resumeWordPath)
          return (
            <div className="flex justify-center">
              <span className="text-gray-400">N/A</span>
            </div>
          );

        if (!["Generated", "Downloaded", "Applied"].includes(row.status) || row.driveUploadInProgress) {
          return <div className="text-center text-sm text-gray-400">Preparing...</div>;
        }

        return (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => handleDownload(row._id)}
              aria-label={`Download resume for ${row.profile?.fullName || "profile"}`}
              title="Download DOCX"
            >
              <Download className="cursor-pointer" />
            </button>
          </div>
        );
      },
    },
    {
      header: "Action",
      accessorKey: "action",
      cell: (row: any) => {
        return (
          <div
            className={`${
              getApplicationDisplayStatus(row) === "Generated" ? "justify-center" : "justify-end"
            } flex items-center h-full gap-2`}
          >
            {(() => {
              if (row.driveUploadInProgress) return null;
              if (row.is_closed) return null;
              switch (row.status) {
                case "Pending":
                  return null;
                case "Generating":
                  if (!processingIsStale(row)) return null;
                  return (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="cursor-pointer bg-red-700 text-white hover:bg-red-600"
                      onClick={() => row.resumeWordPath
                        ? handleDriveUpload(row._id)
                        : handleGenerate(row._id)}
                      title="Automatic processing was interrupted."
                    >
                      {row.resumeWordPath ? "Retry Drive" : "Retry Generate"}
                    </Button>
                  );
                case "Generated":
                  return (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="bg-green-200 text-black cursor-pointer"
                      onClick={() =>
                        handleOnApply(row._id, row.job_url)
                      }
                    >
                      Apply
                    </Button>
                  );
                case "Downloaded":
                  return (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="bg-green-200 text-black cursor-pointer"
                      onClick={() =>
                        handleOnApply(row._id, row.job_url)
                      }
                    >
                      Apply
                    </Button>
                  );

                case "Applied":
                  return (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="cursor-pointer"
                      onClick={() => handleRestore(row._id)}
                    >
                      Restore
                    </Button>
                  );
                case "Failed":
                  return (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="cursor-pointer bg-red-700 text-white hover:bg-red-600"
                      onClick={() => handleGenerate(row._id)}
                      title={row.generationError || "Generation failed"}
                    >
                      Retry Generate
                    </Button>
                  );

                default:
                  return null;
              }
            })()}

            {row.status !== "Pending"
              && row.status !== "Generating"
              && !row.driveUploadInProgress
              && !driveUploadingIds.has(row._id)
              && (
              <Trash2
                onClick={() => handleOnDelete(row._id)}
                className="cursor-pointer text-gray-400 hover:text-blue-900 transition-colors duration-200 active:scale-95"
              />
              )}
          </div>
        )
      },
    },
    {
      header: "Date",
      accessorKey: "date_applied",
      cell: (row: any) => {
        const formatted = formatApplicationDate(row.date_applied);

        return (
          <div className="max-w-48 truncate" title={formatted}>
            {formatted}
          </div>
        );
      },
    },
    {
      header: "Company",
      accessorKey: "company",
      cell: (row: any) => (
        <div className="max-w-48 truncate" title={row.company}>
          {row.company}
        </div>
      ),
    },
    { header: "Job Title", accessorKey: "job_title" },
    {
      header: "Drive Resume",
      accessorKey: "driveDocxLink",
      cell: (row: any) => {
        if (
          row.hasLegacyResume
          && (row.driveUploadInProgress || ["Pending", "Generating"].includes(row.status))
        ) {
          return <div className="text-center text-sm text-gray-400">Migrating...</div>;
        }

        if (row.hasLegacyResume && !row.driveUploadInProgress) {
          const isUploading = driveUploadingIds.has(row._id);
          return (
            <div className="flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={isUploading}
                onClick={() => handleDriveUpload(row._id)}
                title={row.driveUploadError}
              >
                {isUploading
                  ? "Retrying..."
                  : row.driveDocxLink
                    ? row.driveUploadError ? "Retry cleanup" : "Clean legacy"
                    : row.driveUploadError ? "Retry Drive" : "Move to Drive"}
              </Button>
            </div>
          );
        }

        if (!row.driveDocxLink) {
          if (row.resumeWordPath && row.driveUploadInProgress) {
            if (updateIsStale(row.updatedAt)) {
              const isUploading = driveUploadingIds.has(row._id);
              return (
                <div className="flex justify-center">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isUploading}
                    onClick={() => handleDriveUpload(row._id)}
                    title="The previous Google Drive upload was interrupted."
                  >
                    {isUploading ? "Uploading..." : "Retry Drive"}
                  </Button>
                </div>
              );
            }
            return <div className="text-center text-sm text-gray-400">Uploading...</div>;
          }

          return (
            <div className="flex justify-center">
              <span className="text-gray-400">N/A</span>
            </div>
          );
        }
        return (
          <div className="max-w-60 truncate text-center" title="Open the private DOCX in Google Drive">
            <a href={row.driveDocxLink} target="_blank" rel="noopener noreferrer">
              Open in Drive
            </a>
          </div>
        );
      },
    },
    {
      header: "Profile",
      accessorKey: "profile",
      cell: (row: any) => (
        <div className="text-center">{row.profile?.fullName}</div>
      ),
    },
    {
      header: "Description",
      accessorKey: "description",
      cell: (row: any) => (
        <button
          type="button"
          className="whitespace-nowrap text-cyan-300 hover:underline"
          title="Load and copy the full job description"
          onClick={() => handleCopyDescription(row._id)}
        >
          Copy description
        </button>
      ),
    },
  ];

  // ------------------------
  // API Calls
  // ------------------------
  const waitForApplicationActions = useCallback(() => {
    if (activeApplicationActionsRef.current === 0) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      applicationActionsIdleWaitersRef.current.push(resolve);
    });
  }, []);

  const getApplications = useCallback(async (showLoading = false): Promise<any[]> => {
    if (showLoading) {
      setIsLoading(true);
    }

    try {
      while (activeApplicationActionsRef.current > 0) {
        await waitForApplicationActions();
      }

      const requestSequence = ++applicationsRequestSequenceRef.current;
      const request = (async () => {
        try {
          const token = localStorage.getItem("token");
          const searchParams = new URLSearchParams({ page: String(currentPage) });
          if (debouncedCompany) searchParams.set("company", debouncedCompany);
          if (filterStatus) searchParams.set("status", filterStatus);
          const dateBounds = getApplicationDateBounds(filterDate);
          if (dateBounds) {
            searchParams.set("dateFrom", dateBounds.dateFrom);
            searchParams.set("dateTo", dateBounds.dateTo);
          }
          const res = await fetch(
            `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications?${searchParams}`,
            {
              method: "GET",
              headers: {
                "Content-Type": "application/json",
                ...(token && { Authorization: `Bearer ${token}` }),
              },
            }
          );

          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.success) {
            throw new Error(data?.message || data?.error || "Applications could not be loaded.");
          }

          const nextApplications = Array.isArray(data.data) ? data.data : [];
          if (requestSequence !== applicationsRequestSequenceRef.current) {
            return nextApplications;
          }

          const nextTotalPages = Math.max(1, Number(data.pagination?.totalPages) || 1);
          const nextTotal = Math.max(0, Number(data.pagination?.total) || 0);
          setApplications(nextApplications);
          setTotalPages(nextTotalPages);
          setTotalApplications(nextTotal);
          setActiveApplicationIds(Array.isArray(data.activeIds) ? data.activeIds : []);
          setLoadError("");

          if (currentPage > nextTotalPages) {
            setCurrentPage(nextTotalPages);
          }
          return nextApplications;
        } catch (error) {
          if (requestSequence === applicationsRequestSequenceRef.current) {
            setLoadError(error instanceof Error ? error.message : "Applications could not be loaded.");
          }
          return [];
        }
      })();

      applicationsRequestRef.current = request;

      try {
        return await request;
      } finally {
        if (applicationsRequestRef.current === request) {
          applicationsRequestRef.current = null;
        }
      }
    } finally {
      if (showLoading) {
        setIsLoading(false);
      }
    }
  }, [currentPage, debouncedCompany, filterDate, filterStatus, waitForApplicationActions]);

  const runApplicationAction = async <Result,>(action: () => Promise<Result>) => {
    activeApplicationActionsRef.current += 1;
    const pendingApplicationsRequest = applicationsRequestRef.current;

    try {
      if (pendingApplicationsRequest) {
        await pendingApplicationsRequest;
      }

      return await action();
    } finally {
      activeApplicationActionsRef.current = Math.max(
        0,
        activeApplicationActionsRef.current - 1
      );

      if (activeApplicationActionsRef.current === 0) {
        const waiters = applicationActionsIdleWaitersRef.current.splice(0);
        waiters.forEach((resolve) => resolve());
      }
    }
  };

  // ------------------------
  // Lifecycle
  // ------------------------
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setCurrentPage(1);
      setDebouncedCompany(filterCompany.trim());
    }, 350);

    return () => window.clearTimeout(timer);
  }, [filterCompany]);

  useEffect(() => {
    void getApplications(true);
  }, [getApplications]);

  const activeApplicationIdsKey = activeApplicationIds.join(",");

  useEffect(() => {
    if (!activeApplicationIdsKey) {
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const clearPollTimer = () => {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    };

    const pollStatuses = async () => {
      if (cancelled || activeApplicationActionsRef.current > 0) return;

      try {
        const token = localStorage.getItem("token");
        const searchParams = new URLSearchParams({
          ids: activeApplicationIdsKey,
        });
        const response = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/status?${searchParams}`,
          {
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          },
        );
        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.success || cancelled) return;

        const updates = Array.isArray(data.updates) ? data.updates : [];
        if (updates.length > 0) {
          const updatesById = new Map(updates.map((update: any) => [update._id, update]));
          setApplications((current) => current.map((application) => {
            const update = updatesById.get(application._id);
            return update ? { ...application, ...update } : application;
          }));
        }

        setActiveApplicationIds(Array.isArray(data.activeIds) ? data.activeIds : []);
        if (filterStatus && updates.length > 0) {
          await getApplications(false);
        }
      } catch {
        // A later compact poll or a manual refresh can recover transient errors.
      }
    };

    const schedulePoll = () => {
      clearPollTimer();
      if (cancelled || document.visibilityState !== "visible") {
        return;
      }

      pollTimer = setTimeout(async () => {
        pollTimer = undefined;
        if (cancelled || document.visibilityState !== "visible") {
          return;
        }

        await pollStatuses();
        schedulePoll();
      }, APPLICATION_POLL_INTERVAL_MS);
    };

    const handleVisibilityChange = () => {
      clearPollTimer();
      if (document.visibilityState === "visible") {
        void pollStatuses().finally(schedulePoll);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    schedulePoll();

    return () => {
      cancelled = true;
      clearPollTimer();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [activeApplicationIdsKey, filterStatus, getApplications]);

  const handleRestore = async (appId: string) => {
    try {
      setRestoreAppId(appId);
      setConfirmRestoreOpen(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Restore action failed.");
    }
  }

  const handleGenerate = async (appId: string) => {
    setApplications((current) => current.map((application) =>
      application._id === appId ? { ...application, status: "Pending", generationError: null } : application
    ));
    setActiveApplicationIds((current) => current.includes(appId) ? current : [...current, appId]);
    try {
      await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${appId}/generate`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );

        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || data.message || "Failed to generate resume.");
        }

        toast.info(data.message || "Resume generation added to the queue.");
        notifyApplicationQueue();
      });
    } catch (error: any) {
      toast.error(error.message || "Generate failed.");
    } finally {
      await getApplications(false);
    }
  };

  const handleDownload = async (appId: string) => {
    try {
      await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const response = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${appId}/download`,
          {
            method: "GET",
            headers: {
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );

        if (!response.ok) {
          throw new Error("Failed to download generated resume.");
        }

        const blob = await response.blob();
        const blobUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        const contentDisposition = response.headers.get("Content-Disposition");
        const responseFilename = contentDisposition?.match(/filename="([^"]+)"/i)?.[1];
        link.href = blobUrl;
        link.download = responseFilename || "resume.docx";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);

        toast.success("Resume downloaded.");
      });
      await getApplications();
    } catch (error: any) {
      toast.error(error.message || "Download failed.");
      await getApplications(false);
    }
  };

  const handleDriveUpload = async (appId: string) => {
    setDriveUploadingIds((current) => new Set(current).add(appId));
    try {
      await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const response = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${appId}/drive`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );
        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.success) {
          throw new Error(data?.error || data?.message || "Google Drive upload failed.");
        }

        toast.info(data.message || "Google Drive upload added to the queue.");
        notifyApplicationQueue();
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Google Drive upload failed.");
    } finally {
      await getApplications(false);
      setDriveUploadingIds((current) => {
        const next = new Set(current);
        next.delete(appId);
        return next;
      });
    }
  };

  const exportApplications = async (format: "json" | "links") => {
    if (exportingFormat) return;
    setExportingFormat(format);
    try {
      const token = localStorage.getItem("token");
      const searchParams = new URLSearchParams({ format });
      if (debouncedCompany) searchParams.set("company", debouncedCompany);
      if (filterStatus) searchParams.set("status", filterStatus);
      const dateBounds = getApplicationDateBounds(filterDate);
      if (dateBounds) {
        searchParams.set("dateFrom", dateBounds.dateFrom);
        searchParams.set("dateTo", dateBounds.dateTo);
      }

      const response = await fetch(
        `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/export?${searchParams}`,
        {
          headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
          },
        },
      );
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.message || data?.error || "Applications could not be exported.");
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const contentDisposition = response.headers.get("Content-Disposition");
      const responseFilename = contentDisposition?.match(/filename="([^"]+)"/i)?.[1];
      link.href = url;
      link.download = responseFilename
        || `${format === "links" ? "job_links" : "applications"}_${new Date().toISOString().slice(0, 10)}.${format === "links" ? "txt" : "json"}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Applications could not be exported.");
    } finally {
      setExportingFormat(null);
    }
  };

  const exportToJson = () => void exportApplications("json");
  const exportJobLinks = () => void exportApplications("links");

  const handleOnApply = async (appId: string, jobUrl: string) => {
    try {
      if (jobUrl) {
        window.open(jobUrl, "_blank", "noopener,noreferrer");
      }

      setPendingApp({ id: appId, url: jobUrl });
      setConfirmOpen(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Apply action failed.");
    }
  };

  const handleOnDelete = (appId: string) => {
    setPendingDelApp(appId);
    setConfirmDelOpen(true);
  }

  const confirmDelete = async () => {
    if (pendingDelApp === '') return;
    try {
      const deleted = await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${pendingDelApp}`,
          {
            method: "DELETE",
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );

        return res.ok;
      });

      if (deleted) {
        await getApplications();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Application could not be deleted.");
    } finally {
      setConfirmDelOpen(false);
      setPendingDelApp('');
    }
  }


  const confirmApply = async () => {
    if (!pendingApp || confirmingDecision) return;
    setConfirmingDecision("apply");
    try {
      const { res, data } = await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${pendingApp.id}/applied`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );
        const data = await res.json().catch(() => null);
        return { res, data };
      });

      if (res.ok) {
        if (data?.data) {
          setApplications((current) => current.map((application) =>
            application._id === pendingApp.id ? data.data : application
          ));
        }
        await getApplications(false);
        setConfirmOpen(false);
        setPendingApp(null);
      } else {
        toast.error(data?.message || "Failed to set applied status.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Set applied failed.");
    } finally {
      setConfirmingDecision(null);
    }
  };

  const confirmLinkExpired = async () => {
    if (!pendingApp || confirmingDecision) return;
    setConfirmingDecision("expired");
    try {
      const { res, data } = await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${pendingApp.id}/expired`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );
        const data = await res.json().catch(() => null);
        return { res, data };
      });

      if (res.ok) {
        if (data?.data) {
          setApplications((current) => current.map((application) =>
            application._id === pendingApp.id ? data.data : application
          ));
        }
        await getApplications(false);
        setConfirmOpen(false);
        setPendingApp(null);
      } else {
        toast.error(data?.message || "Failed to mark the link as expired.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Set expired status failed.");
    } finally {
      setConfirmingDecision(null);
    }
  };

  const confirmRestore = async () => {
    if (!restoreAppId) return;
    try {
      const restored = await runApplicationAction(async () => {
        const token = localStorage.getItem("token");
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL || "/api"}/applications/${restoreAppId}/restored`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              ...(token && { Authorization: `Bearer ${token}` }),
            },
          }
        );

        return res.ok;
      });

      if (restored) {
        await getApplications();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Restore failed.");
    } finally {
      setConfirmRestoreOpen(false);
      setRestoreAppId(undefined);
    }
  };
  // ------------------------
  // Render
  // ------------------------
  return (
    <div className="dark relative h-screen overflow-hidden bg-slate-950 text-slate-100">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(34,211,238,0.08),transparent_30%)]" />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-slate-950 via-slate-900 to-slate-900/95" />
      {isLoading && <SystemInitializingOverlay />}
      <div className="relative z-10 mx-auto flex h-full flex-col overflow-hidden p-4">
        <Navbar />
        <div className="w-full flex flex-row gap-6 flex-grow">
          <Sidebar />
          <div className="w-[80%] flex h-[calc(100vh-8rem)]">
            <Card className={`${panelClassName} w-full`}>
              <CardHeader className="border-b border-white/8 pb-3">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <CardTitle className="flex items-center text-slate-100">
                      <Users className="mr-2 h-5 w-5 text-cyan-400" />
                      Applications ({totalApplications})
                    </CardTitle>

                    <div className="flex items-center space-x-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-slate-400 hover:bg-white/[0.04] hover:text-cyan-300"
                        onClick={exportToJson}
                        disabled={Boolean(exportingFormat)}
                      >
                        {exportingFormat === "json" ? "Exporting..." : "Export Json"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-slate-400 hover:bg-white/[0.04] hover:text-cyan-300"
                        onClick={exportJobLinks}
                        disabled={Boolean(exportingFormat)}
                      >
                        {exportingFormat === "links" ? "Exporting..." : "Export Job Links"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-slate-400 hover:bg-white/[0.04] hover:text-cyan-300"
                        onClick={() => getApplications(true)}
                      >
                        <RefreshCw className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>

                  {/* Filters Row */}
                  <div className="flex flex-wrap gap-3">
                    <input
                      type="text"
                      placeholder="Filter by company"
                      value={filterCompany}
                      onChange={(e) => setFilterCompany(e.target.value)}
                      className={`w-48 ${fieldClassName}`}
                    />

                    <Select
                      value={filterStatus || "all"}
                      onValueChange={(value) => {
                        setCurrentPage(1);
                        setFilterStatus(value === "all" ? "" : value);
                      }}
                    >
                      <SelectTrigger className={`w-40 ${fieldClassName}`}>
                        <SelectValue placeholder="All Status" />
                      </SelectTrigger>
                      <SelectContent className="border-white/10 bg-[#151c26] text-slate-100">
                        <SelectItem value="all">All Status</SelectItem>
                        <SelectItem value="Pending">Pending</SelectItem>
                        <SelectItem value="Generating">Generating</SelectItem>
                        <SelectItem value="Generated">Generated</SelectItem>
                        <SelectItem value="Downloaded">Downloaded</SelectItem>
                        <SelectItem value="Applied">Applied</SelectItem>
                        <SelectItem value="Expired">Expired</SelectItem>
                        <SelectItem value="Failed">Failed</SelectItem>
                      </SelectContent>
                    </Select>

                    <input
                      type="date"
                      value={filterDate}
                      onChange={(e) => {
                        setCurrentPage(1);
                        setFilterDate(e.target.value);
                      }}
                      className={fieldClassName}
                    />
                  </div>
                </div>
              </CardHeader>

              <CardContent className="flex-1 overflow-hidden">
                {loadError && (
                  <div role="alert" className="mb-4 flex items-center justify-between gap-4 rounded-lg border border-red-500/25 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                    <span>{loadError}</span>
                    <Button variant="outline" size="sm" onClick={() => getApplications(true)}>Retry</Button>
                  </div>
                )}
                <CustomTable
                  columns={columns}
                  data={applications}
                  rowsPerPage={APPLICATION_PAGE_SIZE}
                  pagination={{
                    currentPage,
                    totalPages,
                    onPageChange: setCurrentPage,
                  }}
                  rowOffset={(currentPage - 1) * APPLICATION_PAGE_SIZE}
                  emptyMessage={filtersAreActive ? "No applications match the selected filters." : "No applications yet. Create a job to add your first application."}
                />
              </CardContent>
            </Card>
          </div>
        </div>
        <Dialog
          open={confirmOpen}
          onOpenChange={(open) => {
            if (confirmingDecision) return;
            setConfirmOpen(open);
            if (!open) setPendingApp(null);
          }}
        >
          <DialogContent className={modalClassName} showCloseButton={!confirmingDecision}>
            <DialogHeader>
              <DialogTitle className="text-slate-100">Confirm Apply</DialogTitle>
            </DialogHeader>
            <p className="text-sm leading-6 text-slate-400">
              Are you sure you want to mark this application as <b>Applied</b>?
            </p>
            <DialogFooter className="mt-4 flex flex-col justify-end gap-3 sm:flex-row">
              <Button
                autoFocus
                variant="outline"
                className={modalPrimaryButtonClassName}
                disabled={Boolean(confirmingDecision)}
                onClick={confirmApply}
              >
                Yes, Apply
              </Button>
              <Button
                variant="destructive"
                disabled={Boolean(confirmingDecision)}
                onClick={confirmLinkExpired}
              >
                Link Expired
              </Button>
              <Button
                variant="secondary"
                className={modalSecondaryButtonClassName}
                disabled={Boolean(confirmingDecision)}
                onClick={() => {
                  setConfirmOpen(false);
                  setPendingApp(null);
                }}
              >
                Cancel
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={confirmRestoreOpen} onOpenChange={setConfirmRestoreOpen}>
          <DialogContent className={modalClassName}>
            <DialogHeader>
              <DialogTitle className="text-slate-100">Confirm Restore</DialogTitle>
            </DialogHeader>
            <p className="text-sm leading-6 text-slate-400">
              Are you sure you want to mark this application as <b>Generated</b>?
            </p>
            <DialogFooter className="mt-4 flex justify-end gap-3">
              <Button
                autoFocus
                variant="outline"
                className={modalPrimaryButtonClassName}
                onClick={confirmRestore}
              >
                Yes, Restore
              </Button>
              <Button
                variant="secondary"
                className={modalSecondaryButtonClassName}
                onClick={() => setConfirmRestoreOpen(false)}
              >
                Cancel
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={confirmDelOpen} onOpenChange={setConfirmDelOpen}>
          <DialogContent className={modalClassName}>
            <DialogHeader>
              <DialogTitle className="text-slate-100">Confirm Delete</DialogTitle>
            </DialogHeader>
            <p className="text-sm leading-6 text-slate-400">
              Are you sure you want to <b>Delete</b> this application?
            </p>
            <DialogFooter className="mt-4 flex justify-end gap-3">
              <Button
                autoFocus
                variant="outline"
                className="border-red-400/15 bg-red-500/[0.08] text-red-100 hover:bg-red-500/[0.14] hover:text-white"
                onClick={confirmDelete}
              >
                Yes, Delete
              </Button>
              <Button
                variant="secondary"
                className={modalSecondaryButtonClassName}
                onClick={() => setConfirmDelOpen(false)}
              >
                Cancel
              </Button>              
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
