"use client";

import { Check } from "lucide-react";
import { useState, useTransition } from "react";

import { applyRecommendationAction, type ActionResult } from "@/app/actions";
import { Button } from "@/components/ui/button";

/** Follow the recommended set at its suggested weights (admin). */
export function ApplyRecommendationButton({ count }: { count: number }) {
  const [pending, start] = useTransition();
  const [state, setState] = useState<ActionResult | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        size="sm"
        disabled={pending}
        onClick={() => start(async () => setState(await applyRecommendationAction()))}
      >
        <Check aria-hidden />
        {pending ? "Applying…" : `Follow all ${count} at these weights`}
      </Button>
      {state && (
        <span className={`text-sm ${state.ok ? "text-muted-foreground" : "text-no"}`}>
          {state.message}
        </span>
      )}
    </div>
  );
}
