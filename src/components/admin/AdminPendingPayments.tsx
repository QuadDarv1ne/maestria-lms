"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { t } from "@/lib/i18n";
import { formatCurrency, formatDate } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Loader2, Wallet, CheckCircle2, AlertCircle } from "lucide-react";
import type { Locale } from "@/lib/stores/ui";

interface PendingPayment {
  id: string;
  amount: number;
  currency: string;
  status: string;
  paymentMethod: string;
  paymentProvider: string | null;
  createdAt: string;
  user: { id: string; name: string | null; email: string };
  course: { id: string; title: string };
}

interface AdminPendingPaymentsProps {
  locale: Locale;
}

function methodLabel(method: string | null): string {
  if (!method) return method || "";
  if (method.toUpperCase() === "BANK_TRANSFER") return "Оплата по реквизитам (договор)";
  return method;
}

export function AdminPendingPayments({ locale }: AdminPendingPaymentsProps) {
  const [payments, setPayments] = useState<PendingPayment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [confirming, setConfirming] = useState<PendingPayment | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const res = await fetch("/api/admin/payments?status=pending&limit=50", {
          cache: "no-store",
        });
        if (!res.ok) throw new Error("Failed to load");
        const data = await res.json();
        if (!cancelled) {
          setPayments(data.payments ?? []);
          setError(false);
        }
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  const confirm = useCallback(async () => {
    if (!confirming) return;
    const id = confirming.id;
    setBusyId(id);
    try {
      const res = await fetch(`/api/admin/payments/${id}/complete`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "error");
      }
      toast.success(t("adminPayments.confirmed", locale));
      setPayments((prev) => prev.filter((p) => p.id !== id));
      setConfirming(null);
    } catch {
      toast.error(t("adminPayments.error", locale));
    } finally {
      setBusyId(null);
    }
  }, [confirming, locale]);

  return (
    <Card className="border-0 shadow-sm">
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <Wallet className="w-5 h-5 text-emerald-600" />
          {t("adminPayments.title", locale)}
          {payments.length > 0 && (
            <Badge className="bg-amber-600 text-white border-0 text-xs">
              {payments.length}
            </Badge>
          )}
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          {t("adminPayments.subtitle", locale)}
        </p>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
            <Loader2 className="w-4 h-4 animate-spin" />
            {t("adminPayments.loading", locale)}
          </div>
        ) : error ? (
          <div className="flex items-center gap-2 text-sm text-destructive py-4">
            <AlertCircle className="w-4 h-4" />
            {t("adminPayments.error", locale)}
          </div>
        ) : payments.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4">
            {t("adminPayments.empty", locale)}
          </p>
        ) : (
          <div className="divide-y">
            {payments.map((p) => (
              <div
                key={p.id}
                className="flex flex-col sm:flex-row sm:items-center gap-2 py-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate">
                    {p.course.title}
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    {p.user.name || p.user.email} · {methodLabel(p.paymentMethod)} ·{" "}
                    {formatDate(p.createdAt, locale)}
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-sm font-semibold">
                    {formatCurrency(p.amount, p.currency, locale)}
                  </span>
                  <Button
                    size="sm"
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={() => setConfirming(p)}
                    disabled={busyId === p.id}
                  >
                    {busyId === p.id ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4 mr-1" />
                    )}
                    {t("adminPayments.confirm", locale)}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog
        open={!!confirming}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("adminPayments.confirmTitle", locale)}</DialogTitle>
            <DialogDescription>
              {confirming && (
                <>
                  <span className="font-medium">{confirming.course.title}</span>
                  {" — "}
                  {formatCurrency(confirming.amount, confirming.currency, locale)}
                  <br />
                  {t("adminPayments.confirmDesc", locale)}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirming(null)}
              disabled={!!busyId}
            >
              {t("adminPayments.cancel", locale)}
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={confirm}
              disabled={!!busyId}
            >
              {busyId ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4 mr-1" />
              )}
              {t("adminPayments.confirm", locale)}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
