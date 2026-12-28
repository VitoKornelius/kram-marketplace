export function provisionRuntimeRole(input: {
  connectionString: string; password: string; roleName?: string; expectedDatabase?: string;
}): Promise<{ roleName: string; database: string; tables: number; audit: string; provisioned: boolean }>;
