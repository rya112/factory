import { ThemeToggle } from './components/theme-toggle.tsx';

const NAV = ['Queue', 'Plans', 'Reviews', 'Audit', 'Settings'];

export function App() {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex items-center justify-between border-b border-border px-6 py-3">
        <span className="text-lg font-semibold">Factory</span>
        <ThemeToggle />
      </header>
      <div className="flex flex-1">
        <nav aria-label="Main" className="w-52 border-r border-border p-4">
          <ul className="space-y-1">
            {NAV.map((item) => (
              <li key={item}>
                <span aria-disabled="true" className="block rounded-md px-3 py-2 text-sm text-muted-foreground">
                  {item}
                </span>
              </li>
            ))}
          </ul>
        </nav>
        <main className="flex-1 p-6">
          <h1 className="text-xl font-semibold">Nothing here yet</h1>
          <p className="mt-2 text-sm text-muted-foreground">Sign-in and the work queue arrive in the next stages.</p>
        </main>
      </div>
    </div>
  );
}
