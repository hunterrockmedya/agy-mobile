/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: {
          950: '#07080A',
          900: '#0A0B0D',
          850: '#141518',
          800: '#1C1E22',
          700: '#26282E',
        },
      },
    },
  },
  plugins: [],
};
