"use client";

import { X } from "lucide-react";
import { useState, useTransition } from "react";

import { dismissTraderAction } from "@/app/actions";
import { confirmDismiss } from "@/components/hide-confirm";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Admin: say "no" to a trader for good (stop copying, sell copies, delete, block). */
export function HideButton({ wallet, size = "sm" }: { wallet: string; size?: "sm" | "default" }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const button = (
    <Button
      size={size}
      variant="ghost"
      disabled={pending}
      className="text-muted-foreground hover:text-no"
      title="Not interested: remove for good and never suggest again"
      onClick={() => {
        if (!confirmDismiss((m) => window.confirm(m))) return;
        start(async () => {
          setError(null);
          const res = await dismissTraderAction(wallet);
          if (!res.ok) setError(res.message);
        });
      }}
    >
      <X aria-hidden />
      No
    </Button>
  );
  if (!error) return button;
  return (
    <Tooltip open>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="bottom">{error}</TooltipContent>
    </Tooltip>
  );
}
