import type { ReactNode } from "react";
import NavHeader from "~/components/nav-header";
import { Toaster } from "~/components/ui/sonner";
import { getOrCreateUser } from "~/server/user";

export default async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const user = await getOrCreateUser();

  return (
    <div className="flex min-h-screen flex-col">
      <NavHeader credits={user.credits} />
      <main className="container mx-auto flex-1 py-6">{children}</main>
      <Toaster />
    </div>
  );
}
