export const QMS_LENDING_POOL_ADDRESS: string =
  "0x04C5c8EeFd72245033a0857b92aDc77D228cafC1";


export const QMS_LENDING_POOL_CHAIN_ID = 19480;

export const isLendingPoolDeployed = () => {
  return /^0x[a-fA-F0-9]{40}$/.test(
    QMS_LENDING_POOL_ADDRESS
  );
};
