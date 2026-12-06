import { NextRequest } from "next/server";
import { listBillingApprovals } from "@/lib/billing/approvals";
import { guardRequest, json } from "@/lib/http/api";

export async function GET(req: NextRequest) {
  const guard = await guardRequest(req, {}, { permission: "billing:manage", csrf: false });
  if (!guard.ok) return guard.response;
  const queues = await listBillingApprovals({ userId: guard.session!.sub, role: guard.session!.role });
  return json(queues);
}
