from datetime import datetime, timezone
from typing import Annotated, List, Literal, Optional

from pydantic import BaseModel, Field, PlainSerializer

from .models import ItemType, OrderStatus, PreparationStatus, PaymentMethod


def _as_utc_iso(value: datetime) -> str:
    # Timestamps are stored as naive UTC. Mark them as UTC on the way out so
    # browsers don't misread them as local time.
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


UTCDateTime = Annotated[datetime, PlainSerializer(_as_utc_iso, return_type=str)]


# ---------- Menu ----------
class MenuItemOut(BaseModel):
    id: int
    item_name: str
    item_type: ItemType
    price: float
    prep_time_minutes: int
    availability_status: str

    class Config:
        from_attributes = True


class MenuItemDetailOut(MenuItemOut):
    description: Optional[str] = None
    tags: List[str] = []
    orders_30d: int = 0
    is_popular: bool = False
    learned_prep_minutes: Optional[float] = None


class MenuItemCreate(BaseModel):
    item_name: str = Field(min_length=2, max_length=80)
    item_type: ItemType
    price: float = Field(gt=0, le=1_000_000)
    prep_time_minutes: int = Field(gt=0, le=180)
    description: Optional[str] = Field(default=None, max_length=240)
    tags: List[str] = []


class MenuItemUpdate(BaseModel):
    item_name: Optional[str] = Field(default=None, min_length=2, max_length=80)
    price: Optional[float] = Field(default=None, gt=0, le=1_000_000)
    prep_time_minutes: Optional[int] = Field(default=None, gt=0, le=180)
    description: Optional[str] = Field(default=None, max_length=240)
    tags: Optional[List[str]] = None
    availability_status: Optional[Literal["available", "sold_out"]] = None


# ---------- Staff ----------
class WaiterOut(BaseModel):
    id: int
    first_name: str
    last_name: str

    class Config:
        from_attributes = True


class ChefOut(BaseModel):
    id: int
    first_name: str
    last_name: str

    class Config:
        from_attributes = True


class BartenderOut(BaseModel):
    id: int
    first_name: str
    last_name: str

    class Config:
        from_attributes = True


# ---------- Customer ----------
class CustomerIn(BaseModel):
    first_name: str
    last_name: str
    phone_number: Optional[str] = None
    email: Optional[str] = None


class CustomerOut(BaseModel):
    id: int
    first_name: str
    last_name: str
    phone_number: Optional[str] = None

    class Config:
        from_attributes = True


# ---------- Orders ----------
class OrderItemIn(BaseModel):
    menu_item_id: int
    quantity: int = Field(gt=0, le=50)
    notes: Optional[str] = Field(default=None, max_length=140)


class OrderCreate(BaseModel):
    table_number: int = Field(gt=0)
    customer: CustomerIn
    items: List[OrderItemIn]


class OrderItemOut(BaseModel):
    id: int
    menu_item: MenuItemOut
    quantity: int
    unit_price: float
    subtotal: float
    notes: Optional[str] = None

    class Config:
        from_attributes = True


class PreparationOut(BaseModel):
    id: int
    order_item_id: int
    menu_item: MenuItemOut
    chef: Optional[ChefOut] = None
    bartender: Optional[BartenderOut] = None
    status: PreparationStatus

    class Config:
        from_attributes = True


class ComplaintOut(BaseModel):
    id: int
    description: str
    complaint_date: UTCDateTime
    status: str
    resolution_note: Optional[str] = None
    resolved_at: Optional[UTCDateTime] = None

    class Config:
        from_attributes = True


class RatingOut(BaseModel):
    id: int
    rating_value: int
    comment: Optional[str] = None
    rating_date: UTCDateTime

    class Config:
        from_attributes = True


class PaymentOut(BaseModel):
    id: int
    amount: float
    payment_method: str
    payment_time: UTCDateTime
    status: str
    transaction_reference: str
    tip_amount: Optional[float] = 0.0

    class Config:
        from_attributes = True


class OrderOut(BaseModel):
    id: int
    table_number: int
    status: OrderStatus
    order_time: UTCDateTime
    actual_completion_time: Optional[UTCDateTime] = None
    estimated_waiting_time_minutes: int
    predicted_wait_minutes: Optional[int] = None
    actual_wait_minutes: Optional[float] = None
    total_amount: float
    customer: CustomerOut
    waiter: Optional[WaiterOut] = None
    items: List[OrderItemOut]
    preparations: List[PreparationOut]
    complaint: Optional[ComplaintOut] = None
    rating: Optional[RatingOut] = None
    payment: Optional[PaymentOut] = None

    class Config:
        from_attributes = True


class OrderCreatedOut(OrderOut):
    """Only the response to placing an order carries its guest token. The
    guest's phone keeps it and sends it back on every guest call."""
    guest_token: str


class AssignWaiter(BaseModel):
    waiter_id: int


class AssignPreparer(BaseModel):
    chef_id: Optional[int] = None
    bartender_id: Optional[int] = None


class ComplaintCreate(BaseModel):
    description: str = Field(min_length=1, max_length=1000)


class RatingCreate(BaseModel):
    rating_value: int = Field(ge=1, le=5)
    comment: Optional[str] = Field(default=None, max_length=500)


class PaymentCreate(BaseModel):
    payment_method: PaymentMethod = PaymentMethod.card
    tip_amount: float = Field(default=0, ge=0, le=1_000_000)


class ComplaintResolve(BaseModel):
    resolution_note: str = Field(min_length=1, max_length=500)


# ---------- Staff sign-in ----------
class StaffLogin(BaseModel):
    password: str = Field(max_length=200)


# ---------- Service requests ----------
class ServiceRequestCreate(BaseModel):
    table_number: int = Field(gt=0)
    kind: Literal["waiter", "bill", "water", "cutlery"]


class ServiceRequestAcknowledge(BaseModel):
    waiter_id: int


class ServiceRequestOut(BaseModel):
    id: int
    table_number: int
    kind: str
    status: str
    created_at: UTCDateTime
    acknowledged_at: Optional[UTCDateTime] = None
    resolved_at: Optional[UTCDateTime] = None
    waiter: Optional[WaiterOut] = None

    class Config:
        from_attributes = True


class Recommendation(BaseModel):
    menu_item_id: int
    reason: str
    score: float
