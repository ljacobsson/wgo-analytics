# Google Lighthouse for LighthouseFunction (template.yaml: LighthouseLayer, built by `sam build`).
# Installed under lighthouse/ (/opt/lighthouse/node_modules on Lambda), which is not on NODE_PATH: Lighthouse brings
# its own puppeteer-core (26.x), which must not shadow the Chromium layer's (nodejs/node22, matched to its Chrome).
# lib/lighthouse/audit.ts loads it by path and hands it a page of the Chromium layer's browser, so this
# puppeteer-core is only Lighthouse's internal dependency. Lighthouse needs Node 22.19 or newer.
LIGHTHOUSE_VERSION := 13.7.0

build-LighthouseLayer:
	mkdir -p "$(ARTIFACTS_DIR)/lighthouse"
	npm install --prefix "$(ARTIFACTS_DIR)/lighthouse" --omit=dev --no-audit --no-fund --no-package-lock lighthouse@$(LIGHTHOUSE_VERSION)
	rm -f "$(ARTIFACTS_DIR)/lighthouse/package.json"
	# type declarations and source maps aren't used (the locale files are: Lighthouse imports every one of them)
	find "$(ARTIFACTS_DIR)/lighthouse/node_modules" \( -name '*.d.ts' -o -name '*.map' \) -type f -delete
