import ServiceOrderForm from '../../components/service-order-form';

export default async function ServiceOrderPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <ServiceOrderForm orderId={id} />;
}
