'use strict';
/**
 * Schema & starter seeds for Service Categories, Professional Categories,
 * and relational links to Professional partners (commerza_shop_details) and
 * customer service bookings (commerza_service_bookings).
 *
 * Categories use integer status: 1 = active, 0 = soft-deleted/inactive (DELETE sets status = 0).
 * Both tables store separate `icon_url` and `image_url` columns.
 */
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');

const DB = 'shopping';

const STARTER_SERVICE_CATEGORIES = [
  ['Phone & Mobile Repair', 'phone-mobile-repair', 'Screen replacement, battery change, charging port, mic/speaker & water damage repair.', 1],
  ['Rental Vehicle', 'rental-vehicle', 'Self-drive cars, two-wheelers, scooters, chauffeur cabs & commercial tempo rentals.', 2],
  ['Laptop & Computer Repair', 'laptop-computer-repair', 'Hardware diagnostics, SSD/RAM upgrades, OS setup, hinge & motherboard repair.', 3],
  ['AC Servicing & Repair', 'ac-servicing-repair', 'Jet foam wash, refrigerant gas refill, installation, uninstallation & PCB repair.', 4],
  ['Home Appliance Repair', 'home-appliance-repair', 'Refrigerator, washing machine, microwave, television & kitchen appliance servicing.', 5],
  ['RO & Water Purifier Service', 'ro-water-purifier-service', 'Filter & membrane replacement, new installation, leakage fix & TDS check.', 6],
  ['Electrical Services', 'electrical-services', 'Short-circuit diagnostics, MCB/inverter wiring, smart switch, fan & EV charger install.', 7],
  ['Plumbing Services', 'plumbing-services', 'Pipe leak repair, bathroom & sanitary fittings, tap replacement, geyser & tank lines.', 8],
  ['Home Deep Cleaning & Sanitization', 'home-deep-cleaning', 'Full home deep cleaning, kitchen degreasing, bathroom descaling & sofa/mattress wash.', 9],
  ['Pest Control', 'pest-control', 'Cockroach, termite, bed-bug, mosquito & rodent control treatments.', 10],
  ['Carpentry & Furniture Assembly', 'carpentry-furniture-assembly', 'Door/lock repair, modular furniture assembly, hinges, cupboards & woodwork.', 11],
  ['Painting & Waterproofing', 'painting-waterproofing', 'Interior/exterior wall painting, putty, texture finish & damp waterproofing.', 12],
  ['Car & Bike Wash / Detailing', 'car-bike-wash-detailing', 'Doorstep foam wash, interior vacuuming, rubbing polish & ceramic coating.', 13],
  ['Roadside Assistance & Breakdown', 'roadside-assistance', 'Battery jump-start, flat tyre/puncture repair, emergency fuel & vehicle towing.', 14],
  ['Packers & Movers', 'packers-movers', 'Home shifting, office relocation, packing & local goods transportation.', 15],
  ['CCTV & Smart Home Installation', 'cctv-smart-home', 'CCTV camera setup, DVR/NVR configuration, Wi-Fi & smart door lock install.', 16],
  ['Salon & Beauty at Home', 'salon-beauty-at-home', 'Haircut, facial, manicure/pedicure, bridal makeup & home grooming.', 17],
  ['Laundry & Dry Cleaning', 'laundry-dry-cleaning', 'Wash & fold, steam ironing, dry cleaning & curtain/carpet cleaning.', 18],
  ['Event & Catering Services', 'event-catering-services', 'Stage decoration, sound/lighting setup, photography & event catering.', 19],
  ['Gardening & Lawn Care', 'gardening-lawn-care', 'Plant maintenance, pruning, lawn mowing & terrace garden setup.', 20],
];

const STARTER_PROFESSIONAL_CATEGORIES = [
  ['Electrician', 'electrician', 'Certified residential & commercial electrician, inverter & smart wiring expert.', 1],
  ['Plumber', 'plumber', 'Licensed plumber for sanitary fittings, pipeline leaks & water heater work.', 2],
  ['Mobile & Electronics Technician', 'mobile-electronics-technician', 'Smartphone, tablet & gadget hardware/software repair specialist.', 3],
  ['Computer & IT Technician', 'computer-it-technician', 'Laptop hardware, OS, networking & CCTV installation technician.', 4],
  ['AC & Refrigeration Technician', 'ac-refrigeration-technician', 'Split/window AC servicing, HVAC & cooling systems specialist.', 5],
  ['Appliance Repair Technician', 'appliance-repair-technician', 'Washing machine, refrigerator, microwave, chimney & TV repair specialist.', 6],
  ['Carpenter', 'carpenter', 'Furniture making, door/lock repair & modular woodwork fitter.', 7],
  ['Painter & Polishing Specialist', 'painter-polishing-specialist', 'Interior/exterior painting, wall texture & wood polishing specialist.', 8],
  ['Driver / Chauffeur', 'driver-chauffeur', 'Verified daily, outstation & commercial vehicle driver.', 9],
  ['Auto Mechanic', 'auto-mechanic', 'Two-wheeler & four-wheeler diagnostic and repair mechanic.', 10],
  ['Vehicle Rental Operator', 'vehicle-rental-operator', 'Car, bike, scooter & commercial fleet rental provider.', 11],
  ['Cleaning & Sanitization Specialist', 'cleaning-sanitization-specialist', 'Deep home cleaning, upholstery & sanitization professional.', 12],
  ['Pest Control Technician', 'pest-control-technician', 'Trained pest management and termite treatment operator.', 13],
  ['Mason & Civil Worker', 'mason-civil-worker', 'Tiling, plastering, waterproofing & minor civil repair specialist.', 14],
  ['Welder & Metal Fabricator', 'welder-metal-fabricator', 'Gates, grills, sheds & structural metal fabrication specialist.', 15],
  ['Beautician & Makeup Artist', 'beautician-makeup-artist', 'Bridal makeup, facial & home salon beauty specialist.', 16],
  ['Hair Stylist / Barber', 'hair-stylist-barber', 'Haircut, styling & grooming specialist.', 17],
  ['Physiotherapist / Home Nurse', 'physiotherapist-home-nurse', 'Home physiotherapy, recovery & elder care professional.', 18],
  ['Fitness / Yoga Trainer', 'fitness-yoga-trainer', 'Personal fitness coaching & yoga instructor.', 19],
  ['Photographer & Videographer', 'photographer-videographer', 'Event, portrait & commercial photography/videography professional.', 20],
  ['Event Planner & Decorator', 'event-planner-decorator', 'Wedding, party & corporate event planning and decoration.', 21],
  ['Caterer / Home Chef', 'caterer-home-chef', 'Event catering, bulk meal prep & home chef.', 22],
  ['Tailor & Boutique Designer', 'tailor-boutique-designer', 'Custom stitching, alterations & boutique tailoring specialist.', 23],
  ['Tutor / Coach', 'tutor-coach', 'Academic, music, language & skill coaching tutor.', 24],
  ['Accountant / Tax Consultant', 'accountant-tax-consultant', 'GST, ITR filing, bookkeeping & business compliance consultant.', 25],
];

let ready = null;

function ensureServiceProfessionalSchema() {
  if (!ready) {
    ready = (async () => {
      await ensureCommerzaSchema();

      await db.exec(DB, `
        CREATE SCHEMA IF NOT EXISTS dbo;

        CREATE TABLE IF NOT EXISTS dbo.commerza_service_categories (
          id SERIAL PRIMARY KEY,
          name VARCHAR(120) NOT NULL,
          slug VARCHAR(140) NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          icon_url TEXT NOT NULL DEFAULT '',
          image_url TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          status SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (0, 1)),
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_service_categories_name
          ON dbo.commerza_service_categories (lower(name));
        CREATE INDEX IF NOT EXISTS ix_commerza_service_categories_status
          ON dbo.commerza_service_categories (status, sort_order, id);

        CREATE TABLE IF NOT EXISTS dbo.commerza_professional_categories (
          id SERIAL PRIMARY KEY,
          name VARCHAR(120) NOT NULL,
          slug VARCHAR(140) NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          icon_url TEXT NOT NULL DEFAULT '',
          image_url TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          status SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (0, 1)),
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_professional_categories_name
          ON dbo.commerza_professional_categories (lower(name));
        CREATE INDEX IF NOT EXISTS ix_commerza_professional_categories_status
          ON dbo.commerza_professional_categories (status, sort_order, id);

        ALTER TABLE dbo.commerza_partner_business_type
          ADD COLUMN IF NOT EXISTS member_regno BIGINT;
        ALTER TABLE dbo.commerza_partner_business_type
          ADD COLUMN IF NOT EXISTS business_type_id INTEGER;

        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS professional_category_id INTEGER REFERENCES dbo.commerza_professional_categories(id) ON DELETE SET NULL;
        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS service_category_id INTEGER REFERENCES dbo.commerza_service_categories(id) ON DELETE SET NULL;
        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS service_details_json JSONB NOT NULL DEFAULT '{}'::jsonb;
        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS profile_approval_status VARCHAR(20) NOT NULL DEFAULT 'pending';
        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS profile_approval_remark TEXT NOT NULL DEFAULT '';
        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS profile_reviewed_at TIMESTAMP;
        ALTER TABLE dbo.commerza_shop_details
          ADD COLUMN IF NOT EXISTS profile_reviewed_by VARCHAR(120) NOT NULL DEFAULT '';

        ALTER TABLE dbo.commerza_service_bookings
          ADD COLUMN IF NOT EXISTS service_category_id INTEGER REFERENCES dbo.commerza_service_categories(id) ON DELETE SET NULL;
        ALTER TABLE dbo.commerza_service_bookings
          ADD COLUMN IF NOT EXISTS assigned_pmid BIGINT;
        ALTER TABLE dbo.commerza_service_bookings
          ADD COLUMN IF NOT EXISTS admin_notes TEXT NOT NULL DEFAULT '';
      `);

      const svcCount = Number(await db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_service_categories') || 0);
      if (svcCount === 0) {
        for (const [name, slug, description, sortOrder] of STARTER_SERVICE_CATEGORIES) {
          await db.exec(
            DB,
            `INSERT INTO dbo.commerza_service_categories (name, slug, description, sort_order, status)
             VALUES (@name, @slug, @description, @sortOrder, 1)
             ON CONFLICT DO NOTHING`,
            { name, slug, description, sortOrder }
          );
        }
      }

      const proCount = Number(await db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_professional_categories') || 0);
      if (proCount === 0) {
        for (const [name, slug, description, sortOrder] of STARTER_PROFESSIONAL_CATEGORIES) {
          await db.exec(
            DB,
            `INSERT INTO dbo.commerza_professional_categories (name, slug, description, sort_order, status)
             VALUES (@name, @slug, @description, @sortOrder, 1)
             ON CONFLICT DO NOTHING`,
            { name, slug, description, sortOrder }
          );
        }
      }
    })().catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}

module.exports = { ensureServiceProfessionalSchema };
