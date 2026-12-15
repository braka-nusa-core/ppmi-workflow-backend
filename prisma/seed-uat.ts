/**
 * Adds the fictional UAT insurance companies. For UAT only, never production.
 *
 *   bun prisma/seed-uat.ts           dry run: prints what would change
 *   bun prisma/seed-uat.ts --apply   writes the companies
 *
 * Safe to run again: rows are matched by their unique code (UATINS..), so
 * nothing is duplicated. Re-running resets those rows to the values in
 * uat/insurance-companies.json and restores them if they were deleted.
 * No other data, including users and passwords, is touched.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { PrismaClient } from '../src/generated/prisma/client';
import { createInsuranceCompanySchema } from '../src/insurance-companies/insurance-companies.validation';

const apply = process.argv.includes('--apply');

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

async function main() {
  if ([process.env.NODE_ENV, process.env.MODE].includes('production')) {
    throw new Error('UAT data must not be loaded in production');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

  const file = join(process.cwd(), 'prisma', 'uat', 'insurance-companies.json');
  const companies = z
    .array(createInsuranceCompanySchema)
    .parse(JSON.parse(readFileSync(file, 'utf8')).insuranceCompanies);

  const target = new URL(process.env.DATABASE_URL);
  console.log(apply ? 'Mode: APPLY' : 'Mode: dry run');
  console.log(`Database: ${target.hostname}${target.pathname}`);

  const existing = await prisma.insuranceCompany.findMany({
    where: { code: { in: companies.map((company) => company.code) } },
    select: { code: true },
  });
  const existingCodes = new Set(existing.map((company) => company.code));
  for (const company of companies) {
    const action = existingCodes.has(company.code) ? 'update' : 'create';
    console.log(`  ${action}  ${company.code}  ${company.name}`);
  }

  if (!apply) {
    console.log('\nDry run only. Run again with --apply to write the data.');
    return;
  }

  await prisma.$transaction(
    companies.map((company) =>
      prisma.insuranceCompany.upsert({
        where: { code: company.code },
        update: { ...company, deletedAt: null },
        create: { ...company, code: company.code, name: company.name },
      }),
    ),
  );
  console.log(`\nSaved ${companies.length} insurance companies.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
