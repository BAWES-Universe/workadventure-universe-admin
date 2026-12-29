import { ReactNode } from 'react';
import { ThemeProvider } from '@/app/admin/components/theme-provider';

/** The same dark look as the rest of Orbit, which these pages are opened from: without this they render light. */
export default function AppsLayout({ children }: { children: ReactNode }) {
  return <ThemeProvider attribute="class" defaultTheme="dark" disableTransitionOnChange>{children}</ThemeProvider>;
}
