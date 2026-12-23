'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { getAccessToken, getRoles, homeForRoles } from './lib/api';
import { Loading } from './lib/ui';

export default function HomePage() {
  const router = useRouter();
  useEffect(() => {
    router.replace(getAccessToken() ? homeForRoles(getRoles()) : '/login');
  }, [router]);
  return (
    <main className="mx-auto max-w-5xl px-4 py-10">
      <Loading />
    </main>
  );
}
