import { NextResponse } from "next/server";

export function failure(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status });
}
