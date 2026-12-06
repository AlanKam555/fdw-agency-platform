import { NextRequest } from "next/server";
import { submittedPayload } from "@/lib/billing/approvals";
import { decideBillingApproval } from "@/lib/billing/decide";
import { approvalPayloadSchema } from "@/lib/billing/schemas";
import { guardRequest, json, parseBody, zodMessage } from "@/lib/http/api";

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const payload = await req.json().catch(() => ({}));
  const guard = await guardRequest(req, payload, { permission: "billing:approve" });
  if (!guard.ok) return guard.response;
  const parsed = parseBody(approvalPayloadSchema, payload);
  if (!parsed.success) return json({ error: zodMessage(parsed.error) }, 400);
  const { id } = await context.params;
  const result = await decideBillingApproval({
    id,
    checkerId: guard.session!.sub,
    checkerRole: guard.session!.role,
    decision: "approve",
    payload: submittedPayload(parsed.data.payload),
    ip: guard.ip,
  });
  if (!result.ok) return json({ error: result.error }, result.status);
  return json({ ok: true, already: result.already, note: result.note });
}
