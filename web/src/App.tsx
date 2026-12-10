import { useSession } from './api/session.ts';
import { ThemeToggle } from './components/theme-toggle.tsx';
import { Button } from './components/ui/button.tsx';

const NAV = ['Queue', 'Plans', 'Reviews', 'Audit', 'Settings'];

function SignIn() {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="w-full max-w-sm rounded-lg border border-border p-6">
        <h1 className="text-xl font-semibold">Sign in</h1>
        <p className="mt-2 text-sm text-muted-foreground">Only the operator of this Factory can sign in, with their GitHub account.</p>
        {/* A plain navigation: the server redirects to GitHub and back. */}
        <a
          href="/auth/login"
          className="mt-4 inline-flex h-9 w-full items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Sign in with GitHub
        </a>
      </div>
    </main>
  );
}

export function App() {
  const { state, signOut } = useSession();
  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex items-center justify-between border-b border-border px-6 py-3">
        <span className="text-lg font-semibold">Factory</span>
        <div className="flex items-center gap-3">
          {state.status === 'signed-in' && (
            <>
              <span className="text-sm text-muted-foreground">{state.me.login}</span>
              <Button variant="outline" onClick={() => void signOut()}>
                Sign out
              </Button>
            </>
          )}
          <ThemeToggle />
        </div>
      </header>
      {state.status === 'loading' && <main className="flex-1 p-6" aria-busy="true" />}
      {state.status === 'error' && (
        <main className="flex-1 p-6">
          <h1 className="text-xl font-semibold">The Factory is not reachable</h1>
          <p className="mt-2 text-sm text-muted-foreground">Reload the page in a moment.</p>
        </main>
      )}
      {state.status === 'signed-out' && <SignIn />}
      {state.status === 'signed-in' && (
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
            <p className="mt-2 text-sm text-muted-foreground">The work queue arrives in the next version.</p>
          </main>
        </div>
      )}
    </div>
  );
}
