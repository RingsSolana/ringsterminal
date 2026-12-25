"use client";
// 404 = the generated RingsDesk404 design as is, the path shows up once mounted
import { RingsDesk404Defaults, RingsDesk404Design } from "@/design/RingsDesk404";
import { useDeskLinks } from "@/lib/adapters/useDeskLinks";
import { useHeader } from "@/lib/adapters/useHeader";
import { useNotFound } from "@/lib/adapters/useNotFound";

const Design = RingsDesk404Design as unknown as React.ComponentType<Record<string, unknown>>;

export default function NotFound() {
  return <Design {...RingsDesk404Defaults} {...useHeader()} {...useDeskLinks()} {...useNotFound()} />;
}
