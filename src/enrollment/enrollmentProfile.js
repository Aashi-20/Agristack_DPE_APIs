// The ENROLLMENT DETAILS profile (profile key: enrollmentDetails): whether a person is enrolled in the state's Farmer
// Registry and under which farmer ID, found from the HASH OF THE AADHAAR NUMBER.
//
// Like mapData it is not read from ClickHouse: the row comes from the state's Farmer Registry API (see
// enrollmentClient.js). A service lists it in aiu_service_config with the attributes it returns, and it is searched by
// hashAadhaar (and, if the service wants it as an input, stateLgdCode).
//
// What the Farmer Registry returns for one Aadhaar hash:
//   { status: "Approved with land", farmer_id: "...", enrollment_id: "...", farmer_name: "..." }
// and it becomes one flat row with the attribute names below.
const ENROLLMENT_ATTRIBUTES = {
  status: 'String',
  farmerId: 'String',
  enrollmentId: 'String',
  farmerName: 'String',
};

// What enrollmentDetails can be searched by. hashAadhaar is always needed. stateLgdCode is optional in the sense that a
// service may leave it out of its request_attributes: the state is then the one this deployment serves (STATE_LGD_CODE).
const ENROLLMENT_FILTER_TYPES = { hashAadhaar: 'String', stateLgdCode: 'UInt32' };

// SHA-256 written in hex: exactly 64 characters.
const HASH_RE = /^[0-9a-fA-F]{64}$/;

function toRow(e) {
  return {
    status: e?.status ?? null,
    farmerId: e?.farmer_id ?? null,
    enrollmentId: e?.enrollment_id ?? null,
    farmerName: e?.farmer_name ?? null,
  };
}

// Only the attributes the service lists are returned, in the order it lists them.
function project(rows, attributes) {
  return rows.map((r) => Object.fromEntries(attributes.map((a) => [a, r[a]])));
}

const unknownEnrollmentAttributes = (list) => (list || []).filter((a) => !(a in ENROLLMENT_ATTRIBUTES));

module.exports = { ENROLLMENT_ATTRIBUTES, ENROLLMENT_FILTER_TYPES, HASH_RE, toRow, project, unknownEnrollmentAttributes };
