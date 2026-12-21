/**
 * The signup form's saved draft (rules in lib/signupRules.ts). Best effort:
 * a storage failure only loses the draft.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { parseSignupDraft, SIGNUP_DRAFT_KEY, type SignupDraft } from "./signupRules";

export async function readSignupDraft(phone: string): Promise<SignupDraft | null> {
  try {
    return parseSignupDraft(await AsyncStorage.getItem(SIGNUP_DRAFT_KEY), phone, Date.now());
  } catch {
    return null;
  }
}

export async function saveSignupDraft(draft: Omit<SignupDraft, "savedAt">): Promise<void> {
  try {
    await AsyncStorage.setItem(SIGNUP_DRAFT_KEY, JSON.stringify({ ...draft, savedAt: Date.now() } satisfies SignupDraft));
  } catch {
    // best effort
  }
}

/** On a finished signup and on logout ("Use a different number"). */
export async function discardSignupDraft(): Promise<void> {
  try {
    await AsyncStorage.removeItem(SIGNUP_DRAFT_KEY);
  } catch {
    // best effort
  }
}
