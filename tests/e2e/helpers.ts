/**
 * E2E helpers (F1): read the provisioned account and sign in through
 * the real UI. Every spec starts from a fresh browser context, so each
 * one signs in on its own (successful sign-ins do not count against the
 * login rate limiter).
 */
import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { E2E_ACCOUNT_FILE } from './paths.js';

export interface E2eAccount {
  username: string;
  /** The runtime-generated sign-in value (see global-setup.ts). */
  phrase: string;
}

/** Reads the account provisioned by global-setup.ts. */
export function readE2eAccount(): E2eAccount {
  return JSON.parse(readFileSync(E2E_ACCOUNT_FILE, 'utf8')) as E2eAccount;
}

/**
 * Signs in through the login form and waits for the signed-in shell.
 * Navigates to the app first (the session probe decides the view).
 */
export async function signIn(page: Page): Promise<void> {
  const account = readE2eAccount();
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('login-username').fill(account.username);
  await page.getByTestId('login-password').fill(account.phrase);
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('shell-header')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('signed-in-as')).toContainText(account.username);
}
