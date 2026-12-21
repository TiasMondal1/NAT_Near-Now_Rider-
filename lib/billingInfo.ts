import { apiFetch, plainErrorMessage, type RequestOptions } from "../constants/api";

export type BillingInfo = {
  name: string | null;
  profileImageUrl: string | null;
  upiId: string | null;
};

export async function fetchBillingInfo(token: string, options: RequestOptions = {}): Promise<BillingInfo> {
  const json = await apiFetch<{ success: boolean; billingInfo?: BillingInfo }>(
    "/delivery-partner/billing-info",
    { ...options },
    token
  );
  return json?.billingInfo ?? { name: null, profileImageUrl: null, upiId: null };
}

export async function saveBillingInfo(
  token: string,
  upiId: string
): Promise<{ ok: true; cancelled: boolean } | { ok: false; error: string }> {
  try {
    const json = await apiFetch<{ success: boolean; cancelled?: boolean; error?: string }>(
      "/delivery-partner/billing-info",
      { method: "PATCH", body: { upi_id: upiId } },
      token
    );
    if (!json?.success) {
      return { ok: false, error: json?.error || "Failed to save billing info" };
    }
    return { ok: true, cancelled: !!json.cancelled };
  } catch (e: unknown) {
    return { ok: false, error: plainErrorMessage(e, "Failed to save billing info") };
  }
}
