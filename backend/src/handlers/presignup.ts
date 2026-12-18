import type { PreSignUpTriggerEvent } from 'aws-lambda';
import { allowlistMessage, emailAllowed } from '../lib/allowlist';

/**
 * Cognito pre sign-up trigger, deployed when there is an email allowlist or Google sign-in:
 * - only email domains on the allowlist can create accounts;
 * - an account from Google ("Continue with Google") needs an email address Google has verified. WGO knows users by
 *   their email address, so an unverified one could act as someone else's account.
 */
export async function handler(event: PreSignUpTriggerEvent): Promise<PreSignUpTriggerEvent> {
  // users an admin creates in the console are deliberate exceptions
  if (event.triggerSource === 'PreSignUp_AdminCreateUser') return event;
  const attrs = event.request.userAttributes;
  // Cognito reports these as "PreSignUp failed with error <message>." and adds its own full stop, so leave ours off
  if (event.triggerSource === 'PreSignUp_ExternalProvider' && attrs.email_verified !== 'true') {
    throw new Error('Google has not verified the email address of this account. Verify it with Google, or create an account with your email address and a password');
  }
  if (!emailAllowed(attrs.email ?? '')) throw new Error(allowlistMessage().replace(/\.$/, ''));
  return event;
}
