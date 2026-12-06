import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// this stable fixture id verifies audit identity rendering without a real user account
const actorId = '8b4d0fd7-5e34-45be-93e3-ea5a36ff0001';

// this returns one accepted supabase password session without contacting an identity service
async function mockPasswordSignIn(page: Page) {
  await page.route('**/auth/v1/token?grant_type=password', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      json: {
        access_token: 'e2e-access-token',
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'e2e-refresh-token',
        user: { id: actorId, email: 'operator@example.test', app_metadata: {}, user_metadata: [], aud: 'authenticated', created_at: '2026-01-01T00:00:00Z' },
      },
    });
  });
}

// this exposes the shape required by shared views without coupling to future route metadata
function sharedScenario(version = 4) {
  return {
    version,
    demand_multiplier: 1,
    origin_date: '2026-12-05',
    updated_at: '2026-12-05T12:00:00+00:00',
    dashboard: {
      as_of: '2026-12-05',
      summary: { facilities: 4, medicines: 2, critical: 1, expiring_units: 0 },
      risks: [],
      expiry: [],
      transfers: [{
        id: 'TR-1001', medicine: 'Insulin human 100 IU/mL', source: 'South Clinic', destination: 'Harbor Clinic',
        quantity: 12, arrival_days: 2, lot: 'LOT-1001', expires_on: '2027-06-01', status: 'pending', explanation: 'Shared proposal fixture.',
      }],
      transport_constraints: { cold_chain_medicines: [], routes: [] },
      procurement: [],
      model: { name: 'Fixture model', description: 'Test fixture', validation: { method: 'test', observations: 1, mae: 1, training_mean_baseline_mae: 1, limitations: 'test' } },
    },
  };
}

// this models the server audit response using only fields returned by the shared contract
function auditEntry(version: number, event = 'scenario.updated') {
  return {
    version,
    actor_user_id: actorId,
    event,
    previous_demand_multiplier: 1,
    demand_multiplier: 1.5,
    details: { action: 'scenario' },
    recorded_at: '2026-12-05T12:01:00+00:00',
  };
}

// this opens only the existing-account flow so tests cannot create real users
async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Shared mode' }).click();
  await page.getByLabel('Email').fill('operator@example.test');
  await page.getByLabel('Password').fill('test-password');
  await expect(page.getByRole('link', { name: /sign up/i })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

// this confirms guest stays selected by default and clearly identifies unauthenticated actions
test('guest mode remains the default isolated browser demo', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Guest demo' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(/Guest demo — simulated and unauthenticated/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Shared mode' })).toBeVisible();
  await page.getByRole('button', { name: 'Shared mode' }).click();
  if (process.env.E2E_SHARED_MODE === '1') {
    await expect(page.getByRole('heading', { name: 'Sign in to shared mode' })).toBeVisible();
  } else {
    await expect(page.getByRole('heading', { name: 'Shared mode unavailable' })).toBeVisible();
    await expect(page.getByText(/VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY/)).toBeVisible();
  }
});

test.describe('configured shared workspace', () => {
test.skip(process.env.E2E_SHARED_MODE !== '1', 'shared auth fixtures are enabled only for configured shared-mode runs');

// this verifies password auth, versioned shared updates, transfer decisions, and server audit display
test('signed-in user updates shared demand and transfer with verified audit details', async ({ page }) => {
  await mockPasswordSignIn(page);
  await page.route('**/auth/v1/logout**', async (route) => route.fulfill({ json: {} }));
  let scenario = sharedScenario();
  const audit = [auditEntry(4)];
  await page.route('**/api/shared/scenario', async (route) => {
    const request = route.request();
    expect(request.headers().authorization).toBe('Bearer e2e-access-token');
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      expect(body.expected_version).toBe(scenario.version);
      expect(body.demand_multiplier).toBe(1.5);
      scenario = { ...scenario, version: scenario.version + 1, demand_multiplier: body.demand_multiplier };
      audit.unshift(auditEntry(scenario.version));
    }
    await route.fulfill({ json: scenario });
  });
  await page.route('**/api/shared/audit?limit=50', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer e2e-access-token');
    await route.fulfill({ json: audit });
  });
  await page.route('**/api/shared/transfer-decision', async (route) => {
    const request = route.request();
    expect(request.headers().authorization).toBe('Bearer e2e-access-token');
    const body = request.postDataJSON();
    expect(body).toEqual({ expected_version: scenario.version, action: 'approve', transfer_id: 'TR-1001' });
    scenario = {
      ...scenario,
      version: scenario.version + 1,
      dashboard: {
        ...scenario.dashboard,
        transfers: scenario.dashboard.transfers.map((transfer) => ({ ...transfer, status: 'in_transit' })),
      },
    };
    audit.unshift(auditEntry(scenario.version, 'transfer.approved'));
    await route.fulfill({ json: scenario });
  });
  await page.route('**/api/shared/reset', async (route) => {
    const request = route.request();
    expect(request.headers().authorization).toBe('Bearer e2e-access-token');
    expect(request.postDataJSON()).toEqual({ expected_version: scenario.version });
    scenario = {
      ...scenario,
      version: scenario.version + 1,
      demand_multiplier: 1,
      dashboard: { ...scenario.dashboard, transfers: [] },
    };
    audit.unshift({ ...auditEntry(scenario.version, 'scenario.reset'), details: { action: 'reset', cleared_actions: true } });
    await route.fulfill({ json: scenario });
  });

  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Shared supply scenario' })).toBeVisible();
  await expect(page.getByRole('cell', { name: actorId })).toBeVisible();
  await expect(page.getByRole('cell', { name: '2026-12-05T12:01:00+00:00' })).toBeVisible();
  await expect(page.getByRole('table')).toContainText('Verified actor ID');
  const slider = page.getByRole('slider', { name: /Demand multiplier/ });
  await slider.focus();
  for (let step = 0; step < 10; step += 1) await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveValue('1.5');
  await page.getByRole('button', { name: 'Save shared scenario' }).click();
  await expect(page.getByText('Version 5')).toBeVisible();

  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('shared simulation');
    await dialog.accept();
  });
  await page.getByRole('button', { name: 'Approve Insulin human 100 IU/mL to Harbor Clinic' }).click();
  await expect(page.getByText('Version 6')).toBeVisible();
  await expect(page.getByRole('listitem')).toContainText('Shared status: in_transit');
  await expect(page.getByRole('table')).toContainText('transfer.approved');
  await expect(page.getByRole('table')).toContainText(actorId);
  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('origin date and full audit history will be kept');
    await dialog.accept();
  });
  await page.getByRole('button', { name: 'Reset shared simulation history' }).click();
  await expect(page.getByText('Version 7')).toBeVisible();
  await expect(page.getByRole('table')).toContainText('scenario.reset');
  await expect(page.getByRole('table')).toContainText('transfer.approved');
  const accessibility = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag221', 'wcag222', 'wcag224'])
    .analyze();
  expect(accessibility.violations).toEqual([]);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to shared mode' })).toBeVisible();
  await expect(page.getByRole('cell', { name: actorId })).toHaveCount(0);
});

// this confirms denied shared access stays in shared mode and never loads guest state
for (const status of [401, 403]) {
  test(`shared mode reports ${status} authorization errors without falling back`, async ({ page }) => {
    await mockPasswordSignIn(page);
    await page.route('**/api/shared/scenario', async (route) => {
      await route.fulfill({ status, json: { detail: status === 401 ? 'invalid bearer token' : 'actor is not allowlisted' } });
    });
    await page.route('**/api/shared/audit?limit=50', async (route) => {
      await route.fulfill({ status, json: { detail: 'authorization denied' } });
    });
    await signIn(page);
    await expect(page.getByRole('alert').filter({ hasText: status === 401 ? 'no longer authorized' : 'not authorized' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Shared supply scenario' })).toBeVisible();
    await expect(page.getByText(/Guest demo — simulated and unauthenticated/i)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Shared transfer proposals' })).toHaveCount(0);
    await expect(page.getByRole('cell', { name: actorId })).toHaveCount(0);
  });
}

// this keeps an authorized scenario usable when only audit history is temporarily unavailable
test('audit service failure clears stale audit but retains the authorized scenario', async ({ page }) => {
  await mockPasswordSignIn(page);
  await page.route('**/api/shared/scenario', async (route) => route.fulfill({ json: sharedScenario() }));
  await page.route('**/api/shared/audit?limit=50', async (route) => {
    await route.fulfill({ status: 503, json: { detail: 'audit service unavailable' } });
  });
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Shared transfer proposals' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('audit service unavailable');
  await expect(page.getByRole('listitem')).toContainText('Insulin human 100 IU/mL');
});

// this removes scenario and audit details if the audit endpoint rejects shared authorization
test('audit authorization failure clears scenario and audit details', async ({ page }) => {
  await mockPasswordSignIn(page);
  await page.route('**/api/shared/scenario', async (route) => route.fulfill({ json: sharedScenario() }));
  await page.route('**/api/shared/audit?limit=50', async (route) => {
    await route.fulfill({ status: 403, json: { detail: 'actor is not allowlisted' } });
  });
  await signIn(page);
  await expect(page.getByText('Your signed-in account is not authorized to view this shared workspace.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Shared transfer proposals' })).toHaveCount(0);
  await expect(page.getByRole('cell', { name: actorId })).toHaveCount(0);
  await expect(page.getByText('Audit access was denied; shared data has been cleared.')).toBeVisible();
});

// this removes rendered shared data when a previously authorized write loses access
for (const status of [401, 403]) {
  // this checks denied writes erase the previously visible authenticated workspace
  test(`shared transfer ${status} clears scenario and audit details`, async ({ page }) => {
    await mockPasswordSignIn(page);
    await page.route('**/api/shared/scenario', async (route) => route.fulfill({ json: sharedScenario() }));
    await page.route('**/api/shared/audit?limit=50', async (route) => route.fulfill({ json: [auditEntry(4)] }));
    await page.route('**/api/shared/transfer-decision', async (route) => {
      await route.fulfill({ status, json: { detail: 'authorization is no longer valid' } });
    });
    await signIn(page);
    await expect(page.getByRole('cell', { name: actorId })).toBeVisible();
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'Approve Insulin human 100 IU/mL to Harbor Clinic' }).click();
    await expect(page.getByRole('alert')).toContainText(status === 401 ? 'no longer authorized' : 'not authorized to decide');
    await expect(page.getByRole('heading', { name: 'Shared transfer proposals' })).toHaveCount(0);
    await expect(page.getByRole('cell', { name: actorId })).toHaveCount(0);
  });
}

// this proves stale versions require a deliberate refresh rather than a hidden resubmission
test('409 shared conflict waits for a manual scenario refresh', async ({ page }) => {
  await mockPasswordSignIn(page);
  let reads = 0;
  let updates = 0;
  await page.route('**/api/shared/scenario', async (route) => {
    if (route.request().method() === 'PUT') {
      updates += 1;
      await route.fulfill({ status: 409, json: { detail: 'shared scenario version is stale' } });
      return;
    }
    reads += 1;
    await route.fulfill({ json: sharedScenario(reads === 1 ? 4 : 5) });
  });
  await page.route('**/api/shared/audit?limit=50', async (route) => route.fulfill({ json: [] }));
  await signIn(page);
  const slider = page.getByRole('slider', { name: /Demand multiplier/ });
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('button', { name: 'Save shared scenario' }).click();
  await expect(page.getByRole('alert')).toContainText('Refresh the scenario before trying again');
  expect(reads).toBe(1);
  expect(updates).toBe(1);
  await page.getByRole('button', { name: 'Refresh scenario' }).click();
  await expect(page.getByText('Version 5')).toBeVisible();
  expect(reads).toBe(2);
  expect(updates).toBe(1);
});

// this proves a stale reset requires review of the newly fetched shared version
test('stale reset requires explicit refresh before another confirmed attempt', async ({ page }) => {
  await mockPasswordSignIn(page);
  let reads = 0;
  let resets = 0;
  await page.route('**/api/shared/scenario', async (route) => {
    reads += 1;
    await route.fulfill({ json: sharedScenario(reads === 1 ? 4 : 5) });
  });
  await page.route('**/api/shared/audit?limit=50', async (route) => route.fulfill({ json: [] }));
  await page.route('**/api/shared/reset', async (route) => {
    resets += 1;
    expect(route.request().postDataJSON()).toEqual({ expected_version: 4 });
    await route.fulfill({ status: 409, json: { detail: 'shared scenario version is stale; refresh before confirming reset' } });
  });
  await signIn(page);
  page.once('dialog', (dialog) => {
    expect(dialog.message()).toContain('at version 4');
    void dialog.accept();
  });
  await page.getByRole('button', { name: 'Reset shared simulation history' }).click();
  await expect(page.getByRole('alert')).toContainText('Refresh and review the new version before confirming reset');
  expect(reads).toBe(1);
  expect(resets).toBe(1);
  await page.getByRole('button', { name: 'Refresh scenario' }).click();
  await expect(page.getByText('Version 5')).toBeVisible();
  expect(reads).toBe(2);
  expect(resets).toBe(1);
});
});
