import React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CheckCircle2, TriangleAlert } from "lucide-react";
import { Button, Card } from "../components/ui";

export default function Callback() {
  const [params] = useSearchParams();
  const ok = params.get("oauth") === "ok";
  const provider = params.get("provider") ?? "provider";
  const message = params.get("message");

  return (
    <div className="grid min-h-screen place-items-center bg-bg px-4 text-text">
      <Card className="w-full max-w-sm p-6 text-center">
        <span
          className={
            ok
              ? "mx-auto grid size-12 place-items-center rounded-full bg-success-soft text-success"
              : "mx-auto grid size-12 place-items-center rounded-full bg-danger-soft text-danger"
          }
        >
          {ok ? (
            <CheckCircle2 className="size-6" aria-hidden="true" />
          ) : (
            <TriangleAlert className="size-6" aria-hidden="true" />
          )}
        </span>
        <h1 className="mt-4 text-md font-semibold">
          {ok ? "Sign-in complete" : "Sign-in failed"}
        </h1>
        <p className="mt-1 text-sm text-text-muted">
          {ok
            ? `${provider} is now connected. The account appears under Connections.`
            : message || "The provider did not return a usable code. Try again from Providers."}
        </p>
        <div className="mt-5 flex justify-center gap-2">
          <Link to="/dashboard/providers">
            <Button size="sm">Back to Providers</Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}
