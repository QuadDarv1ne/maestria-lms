import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";
import reactHooksPlugin from "eslint-plugin-react-hooks";

const eslintConfig = [...nextCoreWebVitals, ...nextTypescript, {
  // ESLint 10 resolves a rule's plugin only within the same config object,
  // so our react-hooks rule overrides must re-register the plugin here.
  plugins: {
    "react-hooks": reactHooksPlugin,
  },
  rules: {
    // TypeScript rules
    "@typescript-eslint/no-explicit-any": "warn",
    "@typescript-eslint/no-unused-vars": ["warn", { "argsIgnorePattern": "^_", "varsIgnorePattern": "^_" }],
    "@typescript-eslint/no-non-null-assertion": "warn",
    "@typescript-eslint/ban-ts-comment": "warn",
    "@typescript-eslint/prefer-as-const": "error",
    "@typescript-eslint/no-unused-expressions": "error",

    // React rules
    "react-hooks/exhaustive-deps": "error",
    // New React Hooks v7 rules (eslint-config-next >= 16.3) flag legacy
    // fetch-on-mount and manual-memoization patterns across the codebase.
    // Tracked for migration; warnings keep them visible without breaking CI.
    "react-hooks/set-state-in-effect": "warn",
    "react-hooks/preserve-manual-memoization": "warn",
    "react/no-unescaped-entities": "off",
    "react/display-name": "off",
    "react/prop-types": "off",
    "react-compiler/react-compiler": "off",

    // Next.js rules
    "@next/next/no-img-element": "error",
    "@next/next/no-html-link-for-pages": "off",

    // General JavaScript rules
    "prefer-const": "error",
    "no-unused-vars": "off", // disabled in favor of @typescript-eslint/no-unused-vars
    "no-console": "warn",
    "no-debugger": "warn",
    "no-empty": "warn",
    "no-irregular-whitespace": "error",
    "no-case-declarations": "off",
    "no-fallthrough": "error",
    "no-mixed-spaces-and-tabs": "error",
    "no-redeclare": "error",
    "no-unreachable": "error",
    "no-useless-escape": "warn",
  },
}, {
  files: ["**/*.ts", "**/*.tsx"],
  rules: {
    "no-undef": "off",
  },
}, {
  files: ["**/*.js"],
  rules: {
    "@typescript-eslint/no-require-imports": "off",
  },
}, {
  files: ["src/**/*.ts", "src/**/*.tsx"],
  ignores: ["**/*.test.ts", "**/*.spec.ts", "**/*.test.tsx", "**/*.spec.tsx"],
  rules: {
    "@typescript-eslint/no-non-null-assertion": "error",
  },
}, {
  // patch-extract/ is the unpacked reference archive of the payments patch —
  // a read-only snapshot, not part of the build. Linting it only adds noise.
  // .netlify/ contains a full project snapshot with a stale copy of this
  // config (build artifact) — ESLint 10 would load it and fail on plugins.
  ignores: ["src/generated/**", "node_modules/**", ".next/**", ".netlify/**", ".tmp-turso/**", "out/**", "build/**", "next-env.d.ts", "examples/**", "skills", "eslint.config.mjs", "scripts/**", "prisma/seed.js", "prisma/seed.mjs", "check-db.js", "server-with-csp.js", "public/sw.js", "coverage/**", ".venv-stepik/**", "patch-extract/**"]
}];

export default eslintConfig;
