# GP2 report screenshots (section 12.6, User Interface)

- Commit: `a125c17` (docs: GP2 evidence follow-up, deployed measurements on 833e73b and the raw test logs)
- Date: 2026-11-28
- Browser: Chromium 156.0.8078.4 (Playwright, headless)
- Viewport 1440 x 900, device scale factor 2 (PNG files are 2880 x 1800), light theme, English, time zone Asia/Riyadh,
  unless the line says otherwise. Viewport captures, not full pages, unless the line says "full page".
- Data: a throwaway local database filled with `seedGp2Demo` (the code behind `pnpm --filter api seed:gp2-demo`),
  dropped after the run. Fictional people under `example.test`, password `Demo#Pass123`, no prompt text.
  The development database is not used. The images are not edited.

Run again (Docker Desktop running, `api/.env` filled, ports 3300 and 1620 free):

```
pnpm gp2:screenshots
```

| File | Account | Route | Differs from the request |
| --- | --- | --- | --- |
| `ui-landing.png` | nobody (visitor) | / | - |
| `ui-register.png` | nobody; registers register.demo@example.test through the form | /register (after "Send request") | Captured right after registering through the form (the request allows either). |
| `ui-user-dash.png` | human-resources.user1@example.test | /dashboard | - |
| `ui-activity.png` | human-resources.user1@example.test | /activity | Activity and blocked prompts are two screens (/activity and /blocked); /activity is shown because it holds all risk levels. |
| `ui-dept-dash.png` | human-resources.admin@example.test | /dashboard | - |
| `ui-admin-dash.png` | admin.demo@example.test | /admin/dashboard | - |
| `ui-logs.png` | admin.demo@example.test | /admin/logs (filters: risk Medium, action Warned) | - |
| `ui-pending.png` | admin.demo@example.test | /admin/pending | - |
| `ui-users.png` | admin.demo@example.test | /admin/users, "Manage" on human-resources.user1@example.test | - |
| `ui-policy.png` | admin.demo@example.test | /admin/policy, scrolled to the "Compare departments" section | The matrix is a section of the policy page, below the organisation policy and the department editor; the window is scrolled to it. |
| `ui-rules.png` | admin.demo@example.test | /admin/rules, "Edit" on the TOPIC rule "Demo layoff plans" | Viewport 1440 x 1250 instead of 1440 x 900, so the whole form down to the action fits; the dialog covers most of the rule list behind it. |
| `ui-audit.png` | admin.demo@example.test | /admin/audit | - |
| `ui-arabic.png` | admin.demo@example.test | /admin/dashboard (Arabic) | - |
| `ui-dark.png` | admin.demo@example.test | /admin/dashboard (dark theme) | Optional figure. |
| `ui-mobile.png` | human-resources.user1@example.test | /dashboard (390 x 844, phone) | Optional figure. Viewport 390 x 844 instead of 1440 x 900. |
