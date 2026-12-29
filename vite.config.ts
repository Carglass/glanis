import { configDefaults, defineConfig } from "vite-plus";

const effectBarrels =
  'Metro bundles cannot tree-shake Effect barrels (~4.4 MB vs ~21 MB). Import one module at a time, e.g. `import * as Schema from "effect/Schema"`.';

export default defineConfig({
  test: {
    globalSetup: "./scripts/one-suite-at-a-time.mjs",
    include: ["packages/*/src/**/*.test.ts", "services/*/src/**/*.test.ts", "apps/*/src/**/*.test.{ts,tsx}"],
    // Hooks start test nodes, and a file's first one also builds its database.
    hookTimeout: 30_000,
    // End-to-end node tests sign and verify many ML-DSA-87 objects; shared CI runners need more than 5 s.
    testTimeout: 30_000,
    // `test:changed` follows imports. Core reads its migrations from disk, so a migration change runs everything.
    forceRerunTriggers: [...configDefaults.forceRerunTriggers, "**/migrations/*.sql"],
  },
  fmt: {
    printWidth: 120,
    sortPackageJson: false,
    sortImports: { newlinesBetween: false },
    ignorePatterns: [
      "**/*.md",
      "**/*.html",
      "**/*.toml",
      "assets",
      "packages/api-contract/openapi.json",
      "packages/domain/conformance/vectors",
    ],
  },
  lint: {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "react", "jsx-a11y", "promise", "vitest"],
    categories: { correctness: "error" },
    options: { typeAware: true, typeCheck: true, reportUnusedDisableDirectives: "error" },
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",

      // Correctness
      "eslint/no-unused-vars": [
        "error",
        { args: "all", argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
      // No comment excuses a fall-through: use a disable directive.
      "eslint/no-fallthrough": ["error", { commentPattern: "[^\\s\\S]" }],
      "eslint/no-prototype-builtins": "error",
      "eslint/no-case-declarations": "error",
      "eslint/no-constructor-return": "error",
      "eslint/no-inner-declarations": "error",
      "eslint/no-self-compare": "error",
      "eslint/array-callback-return": ["error", { checkForEach: true }],
      "eslint/radix": "error",
      "eslint/no-array-constructor": "error",
      "eslint/no-new-wrappers": "error",
      "eslint/no-regex-spaces": "error",
      "eslint/no-template-curly-in-string": "error",
      "eslint/no-label-var": "error",
      "eslint/default-case-last": "error",
      "oxc/misrefactored-assign-op": "error",
      "promise/no-return-in-finally": "error",
      "react/static-components": "error",
      "react/jsx-no-comment-textnodes": "error",
      "unicorn/no-document-cookie": "error",
      "eslint/eqeqeq": ["error", "always", { null: "ignore" }],
      "import/no-cycle": "error",
      "react/rules-of-hooks": "error",
      "react/exhaustive-deps": "error",
      // Adds what `exhaustive-deps` leaves out: dependencies an effect does not read.
      // Both report a missing effect dependency.
      "react/exhaustive-effect-dependencies": "error",
      "react/jsx-no-target-blank": "error",
      "react/no-array-index-key": "error",
      "react/button-has-type": "error",
      "react/no-danger": "error",
      "typescript/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
      "typescript/no-floating-promises": ["error", { checkThenables: true }],
      "typescript/prefer-promise-reject-errors": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-empty-object-type": "error",
      "typescript/no-unsafe-function-type": "error",
      "typescript/ban-ts-comment": "error",

      // Suspicious code and clarity
      "eslint/no-var": "error",
      "eslint/no-empty": ["error", { allowEmptyCatch: true }],
      "eslint/no-useless-concat": "error",
      "eslint/no-implicit-coercion": "error",
      "eslint/no-extra-label": "error",
      "eslint/no-lone-blocks": "error",
      "eslint/no-useless-constructor": "error",
      "eslint/no-useless-computed-key": "error",
      "eslint/no-unneeded-ternary": "error",
      "eslint/prefer-numeric-literals": "error",
      "react/jsx-no-useless-fragment": "error",
      "typescript/no-empty-interface": "error",
      "typescript/no-unnecessary-type-constraint": "error",
      "unicorn/no-useless-switch-case": "error",
      "eslint/prefer-rest-params": "error",
      "eslint/prefer-arrow-callback": "error",
      "eslint/prefer-exponentiation-operator": "error",
      "import/no-commonjs": "error",
      "typescript/no-deprecated": "error",
      "unicorn/error-message": "error",
      "unicorn/no-useless-undefined": ["error", { checkArguments: false, checkArrowFunctionBody: false }],
      "unicorn/prefer-date-now": "error",
      "unicorn/prefer-math-min-max": "error",
      "unicorn/no-static-only-class": "error",

      // Style
      "eslint/no-else-return": "error",
      "eslint/no-lonely-if": "error",
      "eslint/no-param-reassign": "error",
      "eslint/one-var": ["error", "never"],
      "eslint/operator-assignment": "error",
      "eslint/prefer-const": "error",
      "eslint/prefer-template": "error",
      "eslint/yoda": "error",
      "typescript/array-type": "error",
      "typescript/consistent-type-definitions": "error",
      "typescript/consistent-type-exports": "error",
      "typescript/consistent-type-imports": ["error", { disallowTypeAnnotations: false }],
      "typescript/no-import-type-side-effects": "error",
      "typescript/no-inferrable-types": "error",
      "typescript/no-namespace": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/prefer-enum-initializers": "error",
      "typescript/prefer-for-of": "error",
      "unicorn/no-lonely-if": "error",
      "unicorn/prefer-at": "error",
      "unicorn/prefer-node-protocol": "error",
      "unicorn/prefer-number-properties": ["error", { checkInfinity: true }],

      // Accessibility
      "jsx-a11y/label-has-associated-control": ["error", { controlComponents: ["DateInput"] }],
      "jsx-a11y/no-static-element-interactions": "error",
      "jsx-a11y/anchor-ambiguous-text": "error",

      // In the correctness category, but not for this codebase.
      // The apps do not use the React Compiler, which these rules prepare code for.
      "react/immutability": "off",
      "react/incompatible-library": "off",
      "react/purity": "off",
      "react/refs": "off",
      "react/set-state-in-effect": "off",
      // `[...set]` in a loop is a snapshot: the body may change the collection.
      "unicorn/no-useless-spread": "off",
      // Both misread Effect's `catch(effect, handler)` or a plain `then(callback)`.
      "promise/no-callback-in-promise": "off",
      "promise/valid-params": "off",
      "jsx-a11y/control-has-associated-label": "off",
      "jsx-a11y/prefer-tag-over-role": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-meaningless-void-operator": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "vitest/expect-expect": "off",
      "vitest/no-conditional-expect": "off",
      "vitest/no-disabled-tests": "off",
      "vitest/no-standalone-expect": "off",
      "vitest/require-mock-type-parameters": "off",
      "vitest/require-to-throw-message": "off",
      "vitest/valid-expect": "off",
      "vitest/valid-title": "off",
    },
    overrides: [
      {
        files: ["packages/domain/**", "packages/api-contract/**", "packages/patient-core/**", "apps/patient-mobile/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [
                "effect",
                ..."index testing ai chat cli cluster crypto devtools encoding eventlog http http-api jose net observability persistence process protobuf reactivity graphql rpc schema socket sql workflow workers ui ui/testing ui/html ui/html/testing ui/kit"
                  .split(" ")
                  .map((name) => `effect/${name}`),
              ].map((name) => ({ name, message: effectBarrels })),
              patterns: [{ group: ["effect/*/index", "effect/**/internal/**"], message: effectBarrels }],
            },
          ],
        },
      },
      // In .ts files the compiler reports early uses.
      {
        files: ["**/*.{js,mjs}"],
        rules: {
          "eslint/no-use-before-define": [
            "error",
            { functions: false, classes: false, variables: false, allowNamedExports: true },
          ],
        },
      },
      // Lets `no-eval` recognise `window.eval`.
      { files: ["apps/**"], env: { browser: true } },
      { files: ["apps/patient-mobile/plugins/**"], rules: { "import/no-commonjs": "off" } },
    ],
  },
});
