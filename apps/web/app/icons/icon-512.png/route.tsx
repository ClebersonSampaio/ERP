import { pwaIcon } from '../_lib/icon';

export const dynamic = 'force-static';

export function GET() {
  return pwaIcon(512);
}
