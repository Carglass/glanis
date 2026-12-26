import { CODE_SYSTEMS, type TerminologyDomain } from "@glanis/domain";

/**
 * A small starter catalog for development and pilots: common primary-care concepts in the
 * international baseline and the US and EU regional code sets. It is not a terminology server.
 * SNOMED CT, ICD-10 and ATC carry their own licence terms, so a deployment loads its licensed
 * code sets through a `TerminologyProvider` (see `search.ts`) instead of extending this list.
 */
export interface CatalogEntry {
  readonly system: string;
  readonly code: string;
  readonly display: string;
  readonly synonyms: readonly string[];
  readonly domains: readonly TerminologyDomain[];
  readonly allergenCategory?: "medication" | "food" | "environment" | "biologic";
  readonly unit?: string;
}

const { snomed, loinc, icd10, icd10cm, rxnorm, atc } = CODE_SYSTEMS;

/** [display, synonyms, WHO ICD-10, ICD-10-CM, SNOMED CT] */
const CONDITIONS: readonly [string, string, string, string, string | null][] = [
  ["Essential hypertension", "high blood pressure htn", "I10", "I10", "38341003"],
  ["Type 2 diabetes mellitus", "t2dm diabetes", "E11.9", "E11.9", "44054006"],
  ["Type 1 diabetes mellitus", "t1dm diabetes", "E10.9", "E10.9", "46635009"],
  ["Asthma", "", "J45.9", "J45.909", "195967001"],
  ["Chronic obstructive pulmonary disease", "copd emphysema", "J44.9", "J44.9", "13645005"],
  ["Depression", "depressive episode major depressive disorder", "F32.9", "F32.9", "35489007"],
  ["Generalized anxiety disorder", "gad anxiety", "F41.1", "F41.1", "21897009"],
  ["Anxiety disorder", "anxiety", "F41.9", "F41.9", "197480006"],
  ["Hyperlipidemia", "high cholesterol dyslipidemia", "E78.5", "E78.5", "55822004"],
  ["Hypothyroidism", "underactive thyroid", "E03.9", "E03.9", "40930008"],
  ["Gastro-esophageal reflux disease", "gerd reflux heartburn", "K21.9", "K21.9", "235595009"],
  ["Atrial fibrillation", "af afib", "I48.9", "I48.91", "49436004"],
  ["Heart failure", "chf congestive", "I50.9", "I50.9", "84114007"],
  ["Coronary artery disease", "cad ischemic heart disease ihd", "I25.1", "I25.10", "414545008"],
  ["Chronic kidney disease", "ckd renal", "N18.9", "N18.9", "709044004"],
  ["Obesity", "", "E66.9", "E66.9", "414916001"],
  ["Migraine", "", "G43.9", "G43.909", "37796009"],
  ["Tension-type headache", "headache tth", "G44.2", "G44.209", "398057008"],
  ["Low back pain", "lumbago backache", "M54.5", "M54.50", "279039007"],
  ["Osteoarthritis", "oa degenerative joint disease", "M19.9", "M19.90", "396275006"],
  ["Rheumatoid arthritis", "ra", "M06.9", "M06.9", "69896004"],
  ["Osteoporosis", "", "M81.9", "M81.0", "64859006"],
  ["Gout", "", "M10.9", "M10.9", "90560007"],
  ["Acute upper respiratory infection", "uri common cold", "J06.9", "J06.9", "54150009"],
  ["Pneumonia", "", "J18.9", "J18.9", "233604007"],
  ["Urinary tract infection", "uti cystitis", "N39.0", "N39.0", "68566005"],
  ["Streptococcal pharyngitis", "strep throat", "J02.0", "J02.0", "43878008"],
  ["Acute bronchitis", "", "J20.9", "J20.9", "10509002"],
  ["Acute sinusitis", "sinus infection", "J01.9", "J01.90", "15805002"],
  ["Allergic rhinitis", "hay fever", "J30.4", "J30.9", "61582004"],
  ["Anemia", "anaemia", "D64.9", "D64.9", "271737000"],
  ["Iron deficiency anemia", "anaemia", "D50.9", "D50.9", "87522002"],
  ["Vitamin D deficiency", "", "E55.9", "E55.9", "34713006"],
  ["HIV disease", "hiv infection", "B24", "B20", "86406008"],
  ["Chronic hepatitis B", "hbv", "B18.1", "B18.1", "61977001"],
  ["Chronic hepatitis C", "hcv", "B18.2", "B18.2", "128302006"],
  ["Chlamydial infection", "chlamydia", "A74.9", "A74.9", "105629000"],
  ["Gonorrhea", "gonorrhoea", "A54.9", "A54.9", "15628003"],
  ["Alcohol dependence", "alcohol use disorder alcoholism", "F10.2", "F10.20", "7200002"],
  ["Opioid dependence", "opioid use disorder oud", "F11.2", "F11.20", "75544000"],
  ["Nicotine dependence", "smoking tobacco use", "F17.2", "F17.210", "56294008"],
  ["Pregnancy", "pregnant state", "Z33", "Z33.1", "77386006"],
  ["Contraceptive management", "contraception birth control", "Z30.9", "Z30.9", "13197004"],
  ["Epilepsy", "seizure disorder", "G40.9", "G40.909", "84757009"],
  ["Alzheimer disease", "dementia", "G30.9", "G30.9", "26929004"],
  ["Schizophrenia", "", "F20.9", "F20.9", "58214004"],
  ["Bipolar disorder", "manic depression", "F31.9", "F31.9", "13746004"],
  ["Post-traumatic stress disorder", "ptsd", "F43.1", "F43.10", "47505003"],
  ["Attention deficit hyperactivity disorder", "adhd", "F90.9", "F90.9", "406506008"],
  ["Atopic dermatitis", "eczema", "L20.9", "L20.9", "24079001"],
  ["Psoriasis", "", "L40.9", "L40.9", "9014002"],
  ["Transient ischemic attack", "tia", "G45.9", "G45.9", "266257000"],
  ["Cerebral infarction", "stroke cva", "I63.9", "I63.9", "230690007"],
  ["Acute myocardial infarction", "heart attack mi", "I21.9", "I21.9", "22298006"],
  ["Benign prostatic hyperplasia", "bph enlarged prostate", "N40", "N40.0", "266569009"],
  ["Insomnia", "sleep", "G47.0", "G47.00", "193462001"],
  ["Headache", "", "R51", "R51.9", "25064002"],
  ["Fever", "pyrexia", "R50.9", "R50.9", "386661006"],
  ["Cough", "", "R05", "R05.9", "49727002"],
  ["Abdominal pain", "", "R10.4", "R10.9", "21522001"],
  ["General adult medical examination", "annual exam check-up physical", "Z00.0", "Z00.00", null],
];

/** [display, synonyms, RxNorm ingredient, ATC] */
const MEDICATIONS: readonly [string, string, string, string][] = [
  ["Metformin", "", "6809", "A10BA02"],
  ["Insulin glargine", "lantus", "274783", "A10AE04"],
  ["Empagliflozin", "jardiance", "1545653", "A10BK03"],
  ["Semaglutide", "ozempic", "1991302", "A10BJ06"],
  ["Sitagliptin", "januvia", "593411", "A10BH01"],
  ["Lisinopril", "ace inhibitor", "29046", "C09AA03"],
  ["Ramipril", "ace inhibitor", "35296", "C09AA05"],
  ["Losartan", "", "52175", "C09CA01"],
  ["Amlodipine", "", "17767", "C08CA01"],
  ["Hydrochlorothiazide", "hctz", "5487", "C03AA03"],
  ["Furosemide", "frusemide lasix", "4603", "C03CA01"],
  ["Spironolactone", "", "9997", "C03DA01"],
  ["Metoprolol", "beta blocker", "6918", "C07AB02"],
  ["Bisoprolol", "beta blocker", "19484", "C07AB07"],
  ["Atorvastatin", "statin", "83367", "C10AA05"],
  ["Simvastatin", "statin", "36567", "C10AA01"],
  ["Rosuvastatin", "statin", "301542", "C10AA07"],
  ["Aspirin", "acetylsalicylic acid", "1191", "B01AC06"],
  ["Clopidogrel", "", "32968", "B01AC04"],
  ["Warfarin", "", "11289", "B01AA03"],
  ["Apixaban", "eliquis", "1364430", "B01AF02"],
  ["Levothyroxine", "thyroxine", "10582", "H03AA01"],
  ["Prednisone", "steroid", "8640", "H02AB07"],
  ["Omeprazole", "ppi", "7646", "A02BC01"],
  ["Pantoprazole", "ppi", "40790", "A02BC02"],
  ["Ondansetron", "", "26225", "A04AA01"],
  ["Salbutamol", "albuterol ventolin", "435", "R03AC02"],
  ["Fluticasone (inhaled)", "", "41126", "R03BA05"],
  ["Montelukast", "", "88249", "R03DC03"],
  ["Cetirizine", "antihistamine", "20610", "R06AE07"],
  ["Amoxicillin", "penicillin", "723", "J01CA04"],
  ["Phenoxymethylpenicillin", "penicillin v", "7984", "J01CE02"],
  ["Cefalexin", "cephalexin", "2231", "J01DB01"],
  ["Azithromycin", "", "18631", "J01FA10"],
  ["Doxycycline", "", "3640", "J01AA02"],
  ["Nitrofurantoin", "", "7454", "J01XE01"],
  ["Ciprofloxacin", "", "2551", "J01MA02"],
  ["Metronidazole", "", "6922", "P01AB01"],
  ["Fluconazole", "", "4450", "J02AC01"],
  ["Valaciclovir", "valacyclovir", "73645", "J05AB11"],
  ["Emtricitabine", "prep", "276237", "J05AF09"],
  ["Ibuprofen", "nsaid", "5640", "M01AE01"],
  ["Naproxen", "nsaid", "7258", "M01AE02"],
  ["Diclofenac", "nsaid", "3355", "M01AB05"],
  ["Paracetamol", "acetaminophen tylenol", "161", "N02BE01"],
  ["Tramadol", "opioid", "10689", "N02AX02"],
  ["Sumatriptan", "triptan", "37418", "N02CC01"],
  ["Gabapentin", "", "25480", "N03AX12"],
  ["Sertraline", "ssri antidepressant", "36437", "N06AB06"],
  ["Fluoxetine", "ssri antidepressant", "4493", "N06AB03"],
  ["Citalopram", "ssri antidepressant", "2556", "N06AB04"],
  ["Escitalopram", "ssri antidepressant", "321988", "N06AB10"],
  ["Quetiapine", "antipsychotic", "51272", "N05AH04"],
  ["Lithium", "", "6448", "N05AN01"],
  ["Lorazepam", "benzodiazepine", "6470", "N05BA06"],
  ["Diazepam", "benzodiazepine", "3322", "N05BA01"],
  ["Buprenorphine", "", "1819", "N07BC01"],
  ["Methadone", "", "6813", "N07BC02"],
  ["Naltrexone", "", "7243", "N07BB04"],
  ["Nicotine", "nicotine replacement", "7407", "N07BA01"],
  ["Varenicline", "", "591622", "N07BA03"],
  ["Allopurinol", "", "519", "M04AA01"],
  ["Colchicine", "", "2683", "M04AC01"],
  ["Tamsulosin", "", "77492", "G04CA02"],
  ["Levonorgestrel", "contraceptive", "6373", "G03AC03"],
];

/** Allergens that are not single medications: SNOMED CT substances and ATC drug classes. */
const SUBSTANCES: readonly CatalogEntry[] = [
  sub(snomed, "373270004", "Penicillin class", "penicillins antibiotic", "medication"),
  sub(snomed, "256349002", "Peanut", "nut", "food"),
  sub(snomed, "227493005", "Cashew nut", "tree nut", "food"),
  sub(snomed, "102263004", "Eggs", "egg", "food"),
  sub(snomed, "3718001", "Cow's milk", "dairy lactose", "food"),
  sub(snomed, "227037002", "Fish", "seafood", "food"),
  sub(snomed, "44027008", "Seafood", "shellfish", "food"),
  sub(snomed, "111088007", "Latex", "rubber", "environment"),
  sub(snomed, "256259004", "Pollen", "hay fever", "environment"),
  sub(snomed, "260147004", "House dust mite", "dust", "environment"),
  sub(snomed, "264287008", "Animal dander", "cat dog", "environment"),
  sub(snomed, "288328004", "Bee venom", "sting", "environment"),
  sub(atc, "J01C", "Penicillins", "beta-lactam antibiotic", "medication"),
  sub(atc, "J01D", "Cephalosporins and other beta-lactams", "cephalosporin", "medication"),
  sub(atc, "J01E", "Sulfonamides and trimethoprim", "sulfa sulpha", "medication"),
  sub(atc, "M01A", "Non-steroidal anti-inflammatory drugs", "nsaid", "medication"),
  sub(atc, "N02A", "Opioids", "opiate", "medication"),
  sub(atc, "C09A", "ACE inhibitors", "angiotensin", "medication"),
];

/** [LOINC, display, synonyms, usual UCUM unit] */
const LABS: readonly [string, string, string, string | undefined][] = [
  ["24321-2", "Basic metabolic panel - Serum or Plasma", "bmp chem 7 electrolytes", undefined],
  ["24323-8", "Comprehensive metabolic panel - Serum or Plasma", "cmp chem 14", undefined],
  ["57021-8", "CBC W Auto Differential panel - Blood", "complete blood count fbc", undefined],
  ["24331-1", "Lipid panel - Serum or Plasma", "lipids cholesterol", undefined],
  ["2345-7", "Glucose [Mass/volume] in Serum or Plasma", "blood sugar", "mg/dL"],
  ["14749-6", "Glucose [Moles/volume] in Serum or Plasma", "blood sugar", "mmol/L"],
  ["4548-4", "Hemoglobin A1c/Hemoglobin.total in Blood", "hba1c a1c glycated", "%"],
  ["2093-3", "Cholesterol [Mass/volume] in Serum or Plasma", "total cholesterol lipid", "mg/dL"],
  ["2085-9", "Cholesterol in HDL [Mass/volume] in Serum or Plasma", "hdl lipid", "mg/dL"],
  ["13457-7", "Cholesterol in LDL [Mass/volume] in Serum or Plasma by calculation", "ldl lipid", "mg/dL"],
  ["2571-8", "Triglyceride [Mass/volume] in Serum or Plasma", "trig lipid", "mg/dL"],
  ["2160-0", "Creatinine [Mass/volume] in Serum or Plasma", "kidney renal", "mg/dL"],
  ["14682-9", "Creatinine [Moles/volume] in Serum or Plasma", "kidney renal", "umol/L"],
  ["62238-1", "Glomerular filtration rate/1.73 sq M.predicted (CKD-EPI)", "egfr kidney renal", "mL/min/{1.73_m2}"],
  ["2951-2", "Sodium [Moles/volume] in Serum or Plasma", "na electrolytes", "mmol/L"],
  ["2823-3", "Potassium [Moles/volume] in Serum or Plasma", "k electrolytes", "mmol/L"],
  ["3094-0", "Urea nitrogen [Mass/volume] in Serum or Plasma", "bun", "mg/dL"],
  ["1742-6", "Alanine aminotransferase [Enzymatic activity/volume] in Serum or Plasma", "alt liver", "U/L"],
  ["1920-8", "Aspartate aminotransferase [Enzymatic activity/volume] in Serum or Plasma", "ast liver", "U/L"],
  ["6768-6", "Alkaline phosphatase [Enzymatic activity/volume] in Serum or Plasma", "alp liver", "U/L"],
  ["1975-2", "Bilirubin.total [Mass/volume] in Serum or Plasma", "liver", "mg/dL"],
  ["3016-3", "Thyrotropin [Units/volume] in Serum or Plasma", "tsh thyroid", "m[IU]/L"],
  ["718-7", "Hemoglobin [Mass/volume] in Blood", "hb hgb cbc", "g/dL"],
  ["4544-3", "Hematocrit [Volume Fraction] of Blood by Automated count", "hct cbc", "%"],
  ["6690-2", "Leukocytes [#/volume] in Blood by Automated count", "wbc white cell cbc", "10*3/uL"],
  ["777-3", "Platelets [#/volume] in Blood by Automated count", "plt cbc", "10*3/uL"],
  ["1988-5", "C reactive protein [Mass/volume] in Serum or Plasma", "crp inflammation", "mg/L"],
  ["30341-2", "Erythrocyte sedimentation rate", "esr inflammation", "mm/h"],
  ["6301-6", "INR in Platelet poor plasma by Coagulation assay", "inr coagulation warfarin", "{INR}"],
  ["2132-9", "Cobalamin (Vitamin B12) [Mass/volume] in Serum or Plasma", "b12", "pg/mL"],
  ["2276-4", "Ferritin [Mass/volume] in Serum or Plasma", "iron", "ng/mL"],
  ["62292-8", "25-Hydroxyvitamin D2+25-Hydroxyvitamin D3 [Mass/volume] in Serum or Plasma", "vitamin d", "ng/mL"],
  ["2857-1", "Prostate specific Ag [Mass/volume] in Serum or Plasma", "psa", "ng/mL"],
  ["14957-5", "Microalbumin [Mass/volume] in Urine", "albuminuria", "mg/L"],
  ["2106-3", "Choriogonadotropin (pregnancy test) [Presence] in Urine", "hcg pregnancy", undefined],
  ["75622-1", "HIV 1 and 2 Ab and HIV1 p24 Ag [Presence] in Serum or Plasma by Immunoassay", "hiv", undefined],
];

/** [SNOMED CT, display, synonyms] */
const PROCEDURES: readonly [string, string, string][] = [
  ["80146002", "Appendectomy", "appendix"],
  ["38102005", "Cholecystectomy", "gallbladder"],
  ["73761001", "Colonoscopy", "endoscopy"],
  ["29303009", "Electrocardiographic procedure", "ecg ekg"],
  ["127783003", "Spirometry", "lung function"],
  ["33879002", "Administration of vaccine", "immunization vaccination"],
  ["82078001", "Collection of blood specimen for laboratory", "venipuncture blood draw"],
  ["90226004", "Cervical cytology smear", "pap smear"],
  ["65200003", "Insertion of intrauterine contraceptive device", "iud coil"],
  ["71651007", "Mammography", "breast"],
  ["16310003", "Ultrasonography", "ultrasound"],
  ["77477000", "Computed tomography", "ct scan"],
  ["113091000", "Magnetic resonance imaging", "mri"],
  ["168537006", "Plain radiography", "x-ray xray"],
  ["399208008", "Plain chest X-ray", "cxr chest x-ray xray"],
  ["3457005", "Patient referral", "referral refer specialist"],
  ["183519002", "Referral to cardiology service", "referral refer cardiologist heart"],
  ["11466000", "Cesarean section", "c-section caesarean"],
  ["90470006", "Prostatectomy", "prostate"],
  ["52734007", "Total hip replacement", "arthroplasty"],
  ["609588000", "Total knee replacement", "arthroplasty"],
  ["232717009", "Coronary artery bypass graft", "cabg"],
  ["415070008", "Percutaneous coronary intervention", "pci stent angioplasty"],
  ["387713003", "Surgical procedure", "surgery operation"],
];

function sub(
  system: string,
  code: string,
  display: string,
  synonyms: string,
  allergenCategory: NonNullable<CatalogEntry["allergenCategory"]>,
): CatalogEntry {
  return { system, code, display, synonyms: words(synonyms), domains: ["substance"], allergenCategory };
}

function words(s: string): string[] {
  return s.split(" ").filter(Boolean);
}

export const STARTER_CATALOG: readonly CatalogEntry[] = [
  ...CONDITIONS.flatMap(([display, syn, who, cm, sct]): CatalogEntry[] => [
    { system: icd10, code: who, display, synonyms: words(syn), domains: ["condition"] },
    { system: icd10cm, code: cm, display, synonyms: words(syn), domains: ["condition"] },
    ...(sct ? [{ system: snomed, code: sct, display, synonyms: words(syn), domains: ["condition"] } as const] : []),
  ]),
  ...MEDICATIONS.flatMap(([display, syn, rx, atcCode]) =>
    (
      [
        [rxnorm, rx],
        [atc, atcCode],
      ] as const
    ).map(
      ([system, code]): CatalogEntry => ({
        system,
        code,
        display,
        synonyms: words(syn),
        domains: ["medication", "substance"],
        allergenCategory: "medication",
      }),
    ),
  ),
  ...SUBSTANCES,
  ...LABS.map(
    ([code, display, syn, unit]): CatalogEntry => ({
      system: loinc,
      code,
      display,
      synonyms: words(syn),
      domains: ["lab"],
      ...(unit ? { unit } : {}),
    }),
  ),
  ...PROCEDURES.map(
    ([code, display, syn]): CatalogEntry => ({
      system: snomed,
      code,
      display,
      synonyms: words(syn),
      domains: ["procedure"],
    }),
  ),
];
