"use client";
// the 404's path: "" on the server and at hydration, then the address bar's (the proxy's rewrites leave that as typed)
import { useEffect, useState } from "react";

export function useNotFound(): { path: string } {
  const [path, setPath] = useState("");
  useEffect(() => setPath(location.pathname), []);
  return { path };
}
