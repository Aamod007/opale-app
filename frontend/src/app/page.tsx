import { SignInButton, SignUpButton, Show } from "@clerk/nextjs";
import Link from "next/link";
import { Button } from "~/components/ui/button";

export default function HomePage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center">
      <div className="container flex flex-col items-center justify-center gap-8 px-4 py-16">
        <div className="font-sans text-4xl font-medium tracking-tight sm:text-6xl">
          <span className="text-foreground">opale</span>
          <span className="font-light text-gray-500">/</span>
          <span className="text-foreground font-light">clips</span>
        </div>
        <p className="text-muted-foreground max-w-md text-center text-lg">
          Upload your podcast and get AI-generated viral clips with
          auto-cropping and subtitles.
        </p>

        <div className="flex items-center gap-4">
          <Show when="signed-out">
            <SignInButton>
              <Button variant="outline" size="lg">
                Sign in
              </Button>
            </SignInButton>
            <SignUpButton>
              <Button size="lg">Get started</Button>
            </SignUpButton>
          </Show>
          <Show when="signed-in">
            <Button size="lg" asChild>
              <Link href="/dashboard">Go to dashboard</Link>
            </Button>
          </Show>
        </div>
      </div>
    </main>
  );
}
