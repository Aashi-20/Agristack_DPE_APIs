const typeDefs = `#graphql
  type CropSurvey {
    stateLgdCode: Int
    districtLgdCode: Int
    subDistrictLgdCode: Int
    villageLgdCode: Int
    farmId: String
    centroidLat: Float
    centroidLong: Float
    surveyNumber: String
    subSurveyNumber: String
    plotArea: Float
    landUsageType: String
    areaUnit: String
    cropSownAreaUnit: String
    landIrrigationSource: String
    landIrrigationType: String
    cropSowingDate: String
    areaTypeId: Int
    cropClassId: Int
    season: String
    year: String
    area: Float
    cropCode: String
    cropName: String
    statusCode: Int
    irrigatedArea: Float
    unirrigatedArea: Float
    cropPhoto: String
    naArea: Float
    fallowArea: Float
    harvestedArea: Float
    perennialCropArea: Float
    biennialCropArea: Float
    cropSownAreaCompleted: Float
    cropSownAreaApproved: Float
    plotStateName: String
    plotDistrictName: String
    plotSubDistrictName: String
    plotVillageName: String
    centralCropName: String
  }

  input FilterInput {
    field: String!
    value: String!
  }

  type Query {
    cropSurvey(filter: [FilterInput!]!): [CropSurvey]
  }
`;

module.exports = typeDefs;
