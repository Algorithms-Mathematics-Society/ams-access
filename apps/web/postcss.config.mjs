const config = {
  plugins: {
    "@tailwindcss/postcss": {},
    // After Tailwind, which joins all style sheets into one.
    "./scripts/postcss-light-dark.cjs": {},
  },
};

export default config;
