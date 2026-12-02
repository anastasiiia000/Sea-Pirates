// Локальные декларации только для tsc без Deno/Supabase SDK.
// В Supabase Edge Runtime этот файл не используется.
declare module 'npm:@supabase/supabase-js@2.91.0' {
  export type SupabaseClient = any;
  export function createClient(url: string, key: string, options?: any): any;
}
declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): void;
};
