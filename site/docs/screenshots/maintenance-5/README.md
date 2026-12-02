# Maintenance 5: visual proof for the Dependabot updates of 1 Dec (PRs 153, 157 to 161)

astro 7.4.12 to 7.4.13, @astrojs/sitemap 3.7.5 to 3.7.6, libphonenumber-js 1.13.16 to 1.13.17 (site and worker),
wrangler 4.162.0 to 4.168.0 (site and worker, with the seven "Assert wrangler" steps in .github/workflows moved to
match), @axe-core/playwright 4.14.0 to 4.14.1 (site/qa), @cloudflare/vitest-plugin 1.8.2 to 1.9.2,
@cloudflare/workers-types 5.20261114.1 to 5.20261124.2 and vitest 5.1.0 to 5.1.1 (worker), and Pillow 12.3.0 to 13.0.0
(brand/card-kit).

Not taken: typescript 5.9.3 to 7.0.2 in site (PR 161). @astrojs/check 0.9.12 accepts typescript 5 or 6 only, so
`npm ci` stops with ERESOLVE; that is why PR 161 failed site, a11y and lighthouse. The site stays on typescript 5.9.3.
PRs 157 and 160 failed only site/tests/workflow-versions.test.mjs (lockfile 4.168.0, workflow pins 4.162.0), which the
moved pins fix.

The lockfiles were regenerated with npm's `--before=2026-11-25T00:00:00Z`. Every package version that is new or changed
in them (86 in all) was published before that time, so none is inside the repo's 7 day Dependabot cooldown. The newest
are @cloudflare/workers-types 5.20261124.2 and @axe-core/playwright 4.14.1 (24 Nov). wrangler 4.168.0 pins
miniflare 5.20261123.1-beta exactly; Dependabot's own lockfile for PR 157 has the same version.

## Built output

phase2-site (d091660) and this branch, each built three ways: noindex (CI), public, and public with
PUBLIC_CF_ANALYTICS_TOKEN set (the deploy-site build). In all three, every HTML, CSS, image, font and `_headers` file is
byte-identical. Two JavaScript files differ, both from libphonenumber-js 1.13.17 (new phone number metadata):
`_astro/phone.<hash>.js` and the lead form script that imports it (`_astro/LeadForm.astro_astro_type_script_index_0_lang.<hash>.js`).
No page of the soft launch build loads either file (the lead form is off), so nothing a visitor receives changes.

The Worker bundle (`wrangler deploy --dry-run`) differs only in libphonenumber-js's phone number metadata.

## Card kit (Pillow 13.0.0)

The 83 file hashes in requirements.txt match PyPI's for Pillow 13.0.0 (released 16 Oct 2026). Under Pillow 13.0.0 raqm is
detected (raqm 0.11.0, HarfBuzz 14.5.0; Pillow 12.3.0 had raqm 0.10.5, HarfBuzz 14.2.1), check_kit.py reports 0 failures,
and render_cards.py renders all six examples. All six PNG files are byte-identical to the Pillow 12.3.0 renders
(0 changed pixels).

## Screenshots

Taken with the PR 132 harness (`../maintenance-2/harness/shots.mjs`, the same recorded Worker responses, fixed clock)
on the noindex builds, with one Chromium binary (158.0.8127.36) for both runs: the same 20 views at 375 and 1280, full
page, at 2x.

- Before and after: 0.0000% of pixels changed on all 40 pairs (`../maintenance-2/harness/diff.py`).
- All 40 PNG files are byte-identical before and after, so the images are not committed. The sha256 values below let
  anyone check a fresh run against them. They differ from the maintenance-4 table because that run used a different
  Chromium build; within this run, before and after match exactly.

| shot | pixels changed (before to after) | sha256 |
|---|---|---|
| 404-1280 | 0.0000% | `0fc5ee297b33ab6204e20c72da18b8cf5688a7f89bd090496d4e894b2c60efc1` |
| 404-375 | 0.0000% | `f085bea16c24377e4495d57b360d77e0c217f6f2b426ea56ae11b5280d2dbe01` |
| about-1280 | 0.0000% | `f1e81b8d23b090122436d3ddc42e69be9ebdf0f20add39f79a5f3abb25352c5c` |
| about-375 | 0.0000% | `98ef00ec1b08d6271ffd45e84bce40750bd57335f0a230872fd80c8fc8a273f2` |
| areas-abu-dhabi-change-1280 | 0.0000% | `150d91da80c5c81463b31143c3156cea9de85408bfe0397334c6f231ef46c5b9` |
| areas-abu-dhabi-change-375 | 0.0000% | `f0b520339e117a4aa40a7cefb5fc922b2efd46e7ce2e777c15dd20260dfa3fee` |
| areas-abu-dhabi-value-1280 | 0.0000% | `e8721823c079b0e5f098ddfabc49d0b9eb2b74a6a809c2e4cd368fe4e1498c73` |
| areas-abu-dhabi-value-375 | 0.0000% | `b61c6a9deececea5fa8d24bf5f138dad050a9c7be1ac9fd1676f1010a923f58c` |
| areas-dubai-change-1280 | 0.0000% | `1f5d151e220cc1047fb6b561d7ec0cb0039f553a3c70f16581c56b3880974072` |
| areas-dubai-change-375 | 0.0000% | `5af992dd4954fdfd19fda71c34944ae1f21eaad52df530193daf50cc1a797ef9` |
| areas-dubai-value-1280 | 0.0000% | `1312515cbb2bf5232cf79f1a96e2f47e29c442f35e0a4ae45dcc474f7b1ee834` |
| areas-dubai-value-375 | 0.0000% | `c32151ba187ee59ed3186fac94da2828fa62439b57395cb73cf79fef74b34476` |
| buy-1280 | 0.0000% | `8d08e400bde1a0f44665410c96e4aa9f01ad55e934a959cffcce4f566ac81cb6` |
| buy-375 | 0.0000% | `e71d7ec0091e1bc583646807ae2e8c52c89d22ab5e8b7258674b50c4e3157702` |
| contact-1280 | 0.0000% | `d0631386afce3070291fa73635a04cf7ad395483f0b0f5ddc67a33c4f217dd74` |
| contact-375 | 0.0000% | `6ed3745c515dacd6fd39a65b4273673362e2aab83a108d864ce97efab184a0ec` |
| faq-1280 | 0.0000% | `71ccbe61f7b8dd54bcbaa0e77e957cee3b32a3efb8edc48fb79390d4a198346a` |
| faq-375 | 0.0000% | `1f5f65a400bc14cb18b9010ff64a24eeb377ce2406d8d0566eb5cd5b41e14a4e` |
| guide-dubai-marina-1280 | 0.0000% | `748fea4eb769aebe50c7f7b8f71837cfa1deb7c3a027968dd233f288a93bf78a` |
| guide-dubai-marina-375 | 0.0000% | `412d57758da5ca0007805d3e81a7889f15fcb473b7c39827abd86ab35e297501` |
| guide-saadiyat-island-1280 | 0.0000% | `56f0818bc555f5691aba12666745f69b26a15b5630972e23253fdceeb70c22ff` |
| guide-saadiyat-island-375 | 0.0000% | `0da9328abbba00375f3dee23a4c922e47a38f7e50b2ccee81f988028b163a7b2` |
| home-1280 | 0.0000% | `4e2664d2709cf06e9d22c9dfbc5a6b758d03b48b6e99d452f9d7c168a0442864` |
| home-375 | 0.0000% | `158be5870d080a07b5bd0488ba8eee1aed5fff2adb30146e956d78d4efc46c2d` |
| insights-1280 | 0.0000% | `b853e6cbd706611f042125829fe76029df0f61a49cdd393bce07d8634e72bb26` |
| insights-375 | 0.0000% | `a01c88f0ff31564ca782b0b419775ecfa1ba9d019884db4e05b79fb37a310bfe` |
| insights-costs-investors-forget-before-yield-1280 | 0.0000% | `3ee87399aa172e3b82dbb9b65ea9a6a2845a524c12918e73ad41ca271a4bbf2a` |
| insights-costs-investors-forget-before-yield-375 | 0.0000% | `9f2ae6d9662d5d078baa3120bbb337128cdd79a920fe0adb9bbd336ab10fb06b` |
| insights-does-rising-transaction-value-mean-rising-prices-1280 | 0.0000% | `f83d1f9440d17781f5bdc932819a682e4a5a7cd97577999493ffc1d671f09e8c` |
| insights-does-rising-transaction-value-mean-rising-prices-375 | 0.0000% | `983c04fd371b3c4ab683a95e6f9d33af94c7db74d4e51a42141da75b120277d4` |
| insights-dubai-2026-so-far-official-numbers-1280 | 0.0000% | `6dc837167338116dcbb8ed0956f430bdcece420e66144ee3bb4369938185fb40` |
| insights-dubai-2026-so-far-official-numbers-375 | 0.0000% | `412294635f392141af73d872995102d25e7a3555f3d4d9958f5f32acf1cb70af` |
| invest-1280 | 0.0000% | `50d5270a9814fff29d3ffbde8bdcb4ef5a1045f8fce03c6c59e01be73733b868` |
| invest-375 | 0.0000% | `6e000fac427971e9560cddc21ca6854675fe1041f5dd4e4a4ff97067f4330583` |
| investment-approach-1280 | 0.0000% | `adc0b43d74830fa4c6c2fa6de46e0257c3d48ccbcd75cbff24c1a403b0ba0521` |
| investment-approach-375 | 0.0000% | `da42b36787df97a8f9d89a56734cbe726124820a6c8e4a6aa4d297780a726c6e` |
| new-launches-1280 | 0.0000% | `689662b3951a19c0cf5edda78cc744b0d588cb4c83fd02d5c58b42f50883fa61` |
| new-launches-375 | 0.0000% | `4adda9db52faafec5e9ee170f89ada43a427b1000d17ae3a39e91a567cee697a` |
| sell-1280 | 0.0000% | `d53009100a4fcf91598abd6dd065ee26b83d1f46221919b6c599b101833823ca` |
| sell-375 | 0.0000% | `91dda2b308771e15a6e63021d302edca9a5256903b181650d4b621b94b12504f` |
